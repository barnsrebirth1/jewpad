// JewPad holder payouts. Every INTERVAL_MIN minutes:
// 1. Launch fees sitting in the fee wallet buy $JEWPAD, and 100% of it is burned.
// 2. $JEWPAD's pump.fun creator fees are claimed and paid out in SOL to holders
//    of at least MIN_HOLD_PCT of supply, split by bag size. The dev keeps none.
// Two wallets: the burn wallet (WALLET_SECRET) gets launch fees; the creator wallet (CREATOR_SECRET)
// launched $JEWPAD, so its creator fees build up there and holders are paid from it.
// Without CREATOR_SECRET, one wallet does both jobs.
import {
  Connection, Keypair, PublicKey, VersionedTransaction, Transaction, ComputeBudgetProgram, LAMPORTS_PER_SOL, SystemProgram,
} from "@solana/web3.js";
import { createBurnCheckedInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";

const env = (k, d) => (process.env[k] ?? "").trim() || d;
const RPC = env("RPC_URL", "https://api.mainnet-beta.solana.com");
// holder lookups (getProgramAccounts) are refused by some free nodes, so try these in order
const HOLDER_RPCS = [...new Set([RPC, "https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com", "https://solana.drpc.org"])];
const MINT = env("JEWPAD_MINT");
const MIN_HOLD_PCT = +env("MIN_HOLD_PCT", "0.2");      // % of supply to qualify
const RESERVE_SOL = +env("RESERVE_SOL", "0.02");       // always left in the wallet for fees
const MIN_RUN_SOL = +env("MIN_RUN_SOL", "0.01");       // below this, wait for the next round
const INTERVAL_MIN = +env("INTERVAL_MIN", "10");
const MIN_PAYOUT_SOL = +env("MIN_PAYOUT_SOL", "0.002"); // smaller claims roll into the next round
const DRY_RUN = env("DRY_RUN", "0") === "1";
const EXCLUDE = new Set(env("EXCLUDE", "").split(",").map((s) => s.trim()).filter(Boolean));
const SB_URL = env("SUPABASE_URL"), SB_KEY = env("SUPABASE_SERVICE_KEY");
const PER_TX = 18;
const RENT_MIN = 890880; // lamports an empty account needs before it can receive SOL

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadWallet(name = "WALLET_SECRET") {
  const s = env(name);
  if (!s) return null;
  return Keypair.fromSecretKey(s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s));
}

const conn = new Connection(RPC, "confirmed");
const wallet = loadWallet();
const creator = loadWallet("CREATOR_SECRET") || wallet;
let mint, tokenProgram, decimals;

async function setup() {
  if (!MINT) throw new Error("Set JEWPAD_MINT to the $JEWPAD contract address.");
  if (!wallet && !DRY_RUN) throw new Error("Set WALLET_SECRET to the fee wallet's private key (Railway secret).");
  mint = new PublicKey(MINT);
  const info = await conn.getAccountInfo(mint);
  if (!info) throw new Error("Mint not found: " + MINT);
  tokenProgram = info.owner;
  decimals = (await conn.getTokenSupply(mint)).value.decimals;
  log(`JewPad drops ready. Mint ${MINT}, token program ${tokenProgram.toBase58().slice(0, 6)}, every ${INTERVAL_MIN} min, launch fees 100% burned, creator fees to holders with ${MIN_HOLD_PCT}%${DRY_RUN ? ", DRY RUN" : ""}`);
  if (wallet) log("Fee wallet:", wallet.publicKey.toBase58());
}

async function myTokenBalance() {
  const ata = getAssociatedTokenAddressSync(mint, wallet.publicKey, false, tokenProgram);
  try { return { ata, amount: BigInt((await conn.getTokenAccountBalance(ata)).value.amount) }; }
  catch { return { ata, amount: 0n }; }
}

async function sendAndConfirm(tx) {
  const raw = tx.serialize();
  const sig = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`Transaction ${sig} failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    if (i % 10 === 9) { try { await conn.sendRawTransaction(raw, { skipPreflight: true }); } catch {} }
  }
  throw new Error(`Transaction ${sig} not confirmed in time`);
}

async function buyJewpad(sol) {
  const r = await fetch(env("PUMPPORTAL_URL", "https://pumpportal.fun/api/trade-local"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey: wallet.publicKey.toBase58(), action: "buy", mint: MINT, amount: +sol.toFixed(6), denominatedInSol: "true", slippage: 15, priorityFee: 0.00005, pool: "auto" }),
  });
  if (r.status !== 200) throw new Error("PumpPortal buy failed: " + r.status + " " + (await r.text()).slice(0, 200));
  const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer()));
  tx.sign([wallet]);
  return sendAndConfirm(tx);
}

async function claimCreatorFees() {
  const r = await fetch(env("PUMPPORTAL_URL", "https://pumpportal.fun/api/trade-local"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey: creator.publicKey.toBase58(), action: "collectCreatorFee", priorityFee: 0.00005, pool: "pump" }),
  });
  if (r.status !== 200) throw new Error("Creator fee claim failed: " + r.status + " " + (await r.text()).slice(0, 200));
  const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer()));
  tx.sign([creator]);
  return sendAndConfirm(tx);
}

// Every wallet holding at least MIN_HOLD_PCT of supply. Pools, bonding curves and other
// program-owned accounts are skipped (their owner is off-curve), as are EXCLUDE and the fee wallet.
export async function snapshot() {
  const supply = BigInt((await conn.getTokenSupply(mint)).value.amount);
  const filters = [{ memcmp: { offset: 0, bytes: mint.toBase58() } }];
  if (tokenProgram.equals(TOKEN_PROGRAM_ID)) filters.push({ dataSize: 165 });
  let accs, lastErr;
  for (const url of HOLDER_RPCS) {
    try { accs = await new Connection(url, "confirmed").getParsedProgramAccounts(tokenProgram, { filters, commitment: "confirmed" }); break; }
    catch (e) { lastErr = e; log(`Holder lookup failed on ${new URL(url).host}, trying the next node`); }
  }
  if (!accs) throw new Error("No node would list holders: " + lastErr?.message);
  const byOwner = new Map();
  for (const a of accs) {
    const p = a.account.data.parsed?.info; if (!p) continue;
    const amt = BigInt(p.tokenAmount.amount); if (amt === 0n || p.state === "frozen") continue;
    const cur = byOwner.get(p.owner) || { total: 0n, best: null, bestAmt: -1n };
    cur.total += amt; if (amt > cur.bestAmt) { cur.best = a.pubkey; cur.bestAmt = amt; }
    byOwner.set(p.owner, cur);
  }
  const min = (supply * BigInt(Math.round(MIN_HOLD_PCT * 1e4))) / 1000000n;
  const out = [];
  for (const [owner, v] of byOwner) {
    if (v.total < min) continue;
    if (EXCLUDE.has(owner) || (wallet && owner === wallet.publicKey.toBase58()) || (creator && owner === creator.publicKey.toBase58())) continue;
    if (!PublicKey.isOnCurve(new PublicKey(owner).toBytes())) continue;
    out.push({ owner, dest: v.best, amount: v.total });
  }
  return { supply, min, holders: out, accounts: accs.length };
}

function split(total, holders) {
  const sum = holders.reduce((a, h) => a + h.amount, 0n);
  const shares = holders.map((h) => ({ ...h, share: (total * h.amount) / sum })).filter((h) => h.share > 0n);
  const used = shares.reduce((a, h) => a + h.share, 0n);
  return { shares, dust: total - used };
}

// Drop history for the site: drops.json on the repo's "stats" branch (written with the workflow's own token).
async function recordGithub(row) {
  const tok = env("GITHUB_TOKEN"), repo = env("GITHUB_REPOSITORY");
  if (!tok || !repo) return;
  const url = `https://api.github.com/repos/${repo}/contents/drops.json`, h = { Authorization: "Bearer " + tok, Accept: "application/vnd.github+json", "User-Agent": "jewpad-drops" };
  for (let tries = 0; tries < 3; tries++) {
    try {
      const cur = await fetch(url + "?ref=stats", { headers: h });
      const j = cur.ok ? await cur.json() : null;
      const data = j ? JSON.parse(Buffer.from(j.content, "base64").toString()) : { totals: {}, recent: [] };
      const tt = data.totals; ["burn_sol", "burned", "paid_sol"].forEach((k) => { tt[k] = (tt[k] || 0) + (row[k] || 0); }); tt.rounds = (tt.rounds || 0) + 1;
      data.recent = [{ t: new Date().toISOString(), ...row }, ...data.recent].slice(0, 200);
      const put = await fetch(url, { method: "PUT", headers: h, body: JSON.stringify({ message: "Drop stats", branch: "stats", sha: j?.sha, content: Buffer.from(JSON.stringify(data)).toString("base64") }) });
      if (put.ok) return;
      log("Stats save refused:", put.status);
    } catch (e) { log("Couldn't save stats:", e.message); }
    await sleep(2000);
  }
}

async function record(row) {
  await recordGithub(row);
  if (!SB_URL || !SB_KEY) return;
  try {
    await fetch(SB_URL + "/rest/v1/jewpad_drops", { method: "POST", headers: { apikey: SB_KEY, Authorization: "Bearer " + SB_KEY, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(row) });
  } catch (e) { log("Couldn't save stats:", e.message); }
}

async function round() {
  if (DRY_RUN && !wallet) {
    const s = await snapshot();
    const fake = 1_000_000n * 10n ** BigInt(decimals);
    const { shares } = split(fake / 2n, s.holders);
    log(`DRY RUN: ${s.accounts} token accounts, ${s.holders.length} wallets qualify (min ${Number(s.min) / 10 ** decimals} tokens).`);
    shares.slice(0, 10).forEach((h) => log(`  ${h.owner} holds ${Number(h.amount) / 10 ** decimals} would get ${Number(h.share) / 10 ** decimals}`));
    return;
  }
  const lamports = () => conn.getBalance(wallet.publicKey);
  const sigs = [];
  const cu = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20000 });
  const bh = async () => (await conn.getLatestBlockhash()).blockhash;
  const f = (n) => Number(n) / 10 ** decimals;

  // 1. launch fees -> buy $JEWPAD -> burn all of it
  const spend = (await lamports()) / LAMPORTS_PER_SOL - RESERVE_SOL;
  let burned = 0n, burnSol = 0;
  if (spend >= MIN_RUN_SOL) {
    log(`Buying $JEWPAD with ${spend.toFixed(4)} SOL of launch fees to burn`);
    if (!DRY_RUN) {
      const before = (await myTokenBalance()).amount;
      sigs.push(await buyJewpad(spend)); await sleep(2000);
      const { ata, amount } = await myTokenBalance();
      burned = amount > before ? amount - before : 0n;
      if (burned > 0n) {
        const tx = new Transaction({ feePayer: wallet.publicKey, recentBlockhash: await bh() })
          .add(cu, createBurnCheckedInstruction(ata, mint, wallet.publicKey, burned, decimals, [], tokenProgram));
        tx.sign(wallet); sigs.push(await sendAndConfirm(tx)); burnSol = spend;
      }
    }
  }

  // 2. creator fees -> SOL to holders (paid from the creator wallet)
  const cLamports = () => conn.getBalance(creator.publicKey);
  const before = await cLamports();
  if (DRY_RUN) { log("DRY RUN: skipping creator fee claim and payouts."); return; }
  try { sigs.push(await claimCreatorFees()); await sleep(1500); } catch (e) { log(e.message); }
  const claimed = (await cLamports()) - before;
  let paid = 0, sent = 0;
  const s = await snapshot();
  const batches = Math.ceil(s.holders.length / PER_TX);
  const pot = claimed - batches * 15000;                    // leave enough for the payout transactions
  if (pot >= MIN_PAYOUT_SOL * LAMPORTS_PER_SOL && s.holders.length) {
    let { shares } = split(BigInt(pot), s.holders);
    const infos = [];
    for (let i = 0; i < shares.length; i += 100) infos.push(...await conn.getMultipleAccountsInfo(shares.slice(i, i + 100).map((h) => new PublicKey(h.owner))));
    shares = shares.filter((h, i) => h.share >= 5000n && ((infos[i]?.lamports || 0) + Number(h.share) >= RENT_MIN));
    for (let i = 0; i < shares.length; i += PER_TX) {
      const batch = shares.slice(i, i + PER_TX);
      const tx = new Transaction({ feePayer: creator.publicKey, recentBlockhash: await bh() }).add(cu);
      batch.forEach((h) => tx.add(SystemProgram.transfer({ fromPubkey: creator.publicKey, toPubkey: new PublicKey(h.owner), lamports: h.share })));
      tx.sign(creator);
      try { sigs.push(await sendAndConfirm(tx)); sent += batch.length; paid += batch.reduce((a, h) => a + Number(h.share), 0); }
      catch (e) { log("Payout batch failed, that SOL rolls into the next round:", e.message); }
    }
  } else log(`Creator fees this round: ${(claimed / LAMPORTS_PER_SOL).toFixed(5)} SOL, rolling into the next round.`);

  log(`Done. Burned ${f(burned)} $JEWPAD. Paid ${(paid / LAMPORTS_PER_SOL).toFixed(5)} SOL to ${sent} holders.`);
  if (burned > 0n || paid > 0) await record({ burn_sol: +burnSol.toFixed(6), burned: f(burned), paid_sol: +(paid / LAMPORTS_PER_SOL).toFixed(6), holders: sent, sigs });
}

async function main() {
  const expect = env("FEE_WALLET"), expectC = env("CREATOR_WALLET");
  if (wallet && expect && wallet.publicKey.toBase58() !== expect) { log(`WALLET_SECRET is the key for ${wallet.publicKey.toBase58()}, not the burn wallet ${expect}. Paste the burn wallet's key.`); process.exit(1); }
  if (expectC && creator === wallet && env("CREATOR_SECRET") === "") log(`CREATOR_SECRET isn't set yet, so the burn wallet also does the creator payouts.`);
  else if (expectC && creator.publicKey.toBase58() !== expectC) { log(`CREATOR_SECRET is the key for ${creator.publicKey.toBase58()}, not the creator wallet ${expectC}. Paste the creator wallet's key.`); process.exit(1); }
  if (process.argv.includes("--check")) {
    if (!wallet) { log("WALLET_SECRET isn't set."); process.exit(1); }
    log(`Key OK: WALLET_SECRET matches the burn wallet ${wallet.publicKey.toBase58()}`);
    if (creator !== wallet) log(`Key OK: CREATOR_SECRET matches the creator wallet ${creator.publicKey.toBase58()}`);
    // ask PumpPortal for a creator-fee claim transaction, but don't send it
    const r = await fetch(env("PUMPPORTAL_URL", "https://pumpportal.fun/api/trade-local"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ publicKey: creator.publicKey.toBase58(), action: "collectCreatorFee", priorityFee: 0.00005, pool: "pump" }) });
    if (r.status === 200) { const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer())); log(`Claim call OK: PumpPortal built a creator-fee claim (${tx.message.compiledInstructions.length} instructions). Not sent.`); }
    else log(`Claim call answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    log("Burn wallet SOL:", (await conn.getBalance(wallet.publicKey)) / LAMPORTS_PER_SOL, creator !== wallet ? "Creator wallet SOL: " + (await conn.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL : "");
    return;
  }
  if (!MINT) { log("JEWPAD_MINT isn't set yet, nothing to do."); return; }
  if (!wallet && !DRY_RUN) { log("WALLET_SECRET isn't set yet, nothing to do."); return; }
  await setup();
  if (process.argv.includes("--once")) return round();
  const mi = process.argv.indexOf("--minutes"), stopAt = mi > 0 ? Date.now() + +process.argv[mi + 1] * 60000 : Infinity;
  for (;;) {
    const ms = INTERVAL_MIN * 60000, wait = ms - (Date.now() % ms) + 5000;   // run at :00, :10, :20 ...
    if (Date.now() + wait > stopAt) { log("Handing over to the next scheduled run."); return; }
    log(`Next drop in ${Math.round(wait / 1000)}s`);
    await sleep(wait);
    try { await round(); } catch (e) { log("Round failed:", e.message); }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { log("Fatal:", e.message); process.exit(1); });
