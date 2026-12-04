// JewPad holder drops.
// Every INTERVAL_MIN minutes: take the SOL that launch fees sent to the fee wallet,
// buy $JEWPAD with it, burn half, and send the other half to $JEWPAD holders
// (pro rata, wallets holding at least MIN_HOLD_PCT of supply).
import {
  Connection, Keypair, PublicKey, VersionedTransaction, Transaction, ComputeBudgetProgram, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  createBurnCheckedInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import bs58 from "bs58";

const env = (k, d) => (process.env[k] ?? "").trim() || d;
const RPC = env("RPC_URL", "https://api.mainnet-beta.solana.com");
// holder lookups (getProgramAccounts) are refused by some free nodes, so try these in order
const HOLDER_RPCS = [...new Set([RPC, "https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com", "https://solana.drpc.org"])];
const MINT = env("JEWPAD_MINT");
const MIN_HOLD_PCT = +env("MIN_HOLD_PCT", "0.2");      // % of supply to qualify
const BURN_SHARE = +env("BURN_SHARE", "0.5");          // share of each buy that gets burned
const RESERVE_SOL = +env("RESERVE_SOL", "0.02");       // always left in the wallet for fees
const MIN_RUN_SOL = +env("MIN_RUN_SOL", "0.01");       // below this, wait for the next round
const INTERVAL_MIN = +env("INTERVAL_MIN", "10");
const DRIP_DAYS = +env("DRIP_DAYS", "30");             // each round drips 1/(rounds in DRIP_DAYS) of the reserve, so it never runs dry
const DRY_RUN = env("DRY_RUN", "0") === "1";
const EXCLUDE = new Set(env("EXCLUDE", "").split(",").map((s) => s.trim()).filter(Boolean));
const SB_URL = env("SUPABASE_URL"), SB_KEY = env("SUPABASE_SERVICE_KEY");
const PER_TX = 10;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadWallet() {
  const s = env("WALLET_SECRET");
  if (!s) return null;
  return Keypair.fromSecretKey(s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s));
}

const conn = new Connection(RPC, "confirmed");
const wallet = loadWallet();
let mint, tokenProgram, decimals;

async function setup() {
  if (!MINT) throw new Error("Set JEWPAD_MINT to the $JEWPAD contract address.");
  if (!wallet && !DRY_RUN) throw new Error("Set WALLET_SECRET to the fee wallet's private key (Railway secret).");
  mint = new PublicKey(MINT);
  const info = await conn.getAccountInfo(mint);
  if (!info) throw new Error("Mint not found: " + MINT);
  tokenProgram = info.owner;
  decimals = (await conn.getTokenSupply(mint)).value.decimals;
  log(`JewPad drops ready. Mint ${MINT}, token program ${tokenProgram.toBase58().slice(0, 6)}, every ${INTERVAL_MIN} min, burn ${BURN_SHARE * 100}%, min hold ${MIN_HOLD_PCT}%${DRY_RUN ? ", DRY RUN" : ""}`);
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
    if (EXCLUDE.has(owner) || (wallet && owner === wallet.publicKey.toBase58())) continue;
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
      const data = j ? JSON.parse(Buffer.from(j.content, "base64").toString()) : { totals: { spent_sol: 0, burned: 0, dropped: 0, rounds: 0 }, recent: [] };
      data.totals.spent_sol += row.spent_sol; data.totals.burned += row.burned; data.totals.dropped += row.dropped; data.totals.rounds += 1;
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
  const bal = (await conn.getBalance(wallet.publicKey)) / LAMPORTS_PER_SOL;
  const spend = bal - RESERVE_SOL;
  const before = (await myTokenBalance()).amount;          // $JEWPAD already in the wallet = the drop reserve
  const drip = DRIP_DAYS > 0 ? before / BigInt(Math.round(DRIP_DAYS * 24 * 60 / INTERVAL_MIN)) : 0n;
  const sigs = [];
  let bought = 0n;
  if (spend >= MIN_RUN_SOL) {
    log(`Buying $JEWPAD with ${spend.toFixed(4)} SOL of launch fees`);
    if (DRY_RUN) { log("DRY RUN: skipping buy, burn and drop."); return; }
    sigs.push(await buyJewpad(spend));
    await sleep(2000);
    bought = (await myTokenBalance()).amount - before;
    if (bought < 0n) bought = 0n;
  }
  if (bought === 0n && drip === 0n) { log("No launch fees and no reserve to drip this round."); return; }
  if (DRY_RUN) { log("DRY RUN: would drip", Number(drip) / 10 ** decimals); return; }
  const { ata } = await myTokenBalance();

  const s = await snapshot();
  let toBurn = (bought * BigInt(Math.round(BURN_SHARE * 1000))) / 1000n;
  const fromLaunches = bought - toBurn;
  let toDrop = fromLaunches + drip;
  if (!s.holders.length) { toBurn += fromLaunches; toDrop = 0n; }
  const { shares } = toDrop > 0n ? split(toDrop, s.holders) : { shares: [] };   // rounding dust stays in the reserve

  const cu = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20000 });
  const bh = async () => (await conn.getLatestBlockhash()).blockhash;

  if (toBurn > 0n) {
    const tx = new Transaction({ feePayer: wallet.publicKey, recentBlockhash: await bh() })
      .add(cu, createBurnCheckedInstruction(ata, mint, wallet.publicKey, toBurn, decimals, [], tokenProgram));
    tx.sign(wallet); sigs.push(await sendAndConfirm(tx));
  }
  let sent = 0, sentAmt = 0n;
  for (let i = 0; i < shares.length; i += PER_TX) {
    const batch = shares.slice(i, i + PER_TX);
    const tx = new Transaction({ feePayer: wallet.publicKey, recentBlockhash: await bh() }).add(cu);
    batch.forEach((h) => tx.add(createTransferCheckedInstruction(ata, mint, h.dest, wallet.publicKey, h.share, decimals, [], tokenProgram)));
    tx.sign(wallet);
    try { sigs.push(await sendAndConfirm(tx)); sent += batch.length; sentAmt += batch.reduce((a, h) => a + h.share, 0n); }
    catch (e) { log("Drop batch failed, tokens stay in the wallet for next round:", e.message); }
  }
  const f = (n) => Number(n) / 10 ** decimals;
  log(`Done. Launch fees ${spend >= MIN_RUN_SOL ? spend.toFixed(4) : 0} SOL. Burned ${f(toBurn)}. Dripped ${f(drip)} from the reserve. Sent ${f(sentAmt)} to ${sent} holders.`);
  await record({ spent_sol: spend >= MIN_RUN_SOL ? +spend.toFixed(6) : 0, burned: f(toBurn), dripped: f(drip), dropped: f(sentAmt), holders: sent, sigs });
}

async function main() {
  const expect = env("FEE_WALLET");
  if (wallet && expect && wallet.publicKey.toBase58() !== expect) { log(`WALLET_SECRET is the key for ${wallet.publicKey.toBase58()}, not the fee wallet ${expect}. Paste the fee wallet's key.`); process.exit(1); }
  if (process.argv.includes("--check")) { log(wallet ? `Key OK: WALLET_SECRET matches the fee wallet ${wallet.publicKey.toBase58()}` : "WALLET_SECRET isn't set."); if (!wallet) process.exit(1); return; }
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
