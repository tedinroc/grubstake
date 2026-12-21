// One relayer account's send queue. The landing contract calls relayer.require_auth(), so a landing's
// transaction source is the relayer account itself, and the network keeps at most one pending transaction
// per source account: a relayer account lands about one transaction per ledger. Everything that can be
// checked before that (the entry's form and signature, the enforcing simulation, the quote, the limits) is
// checked before an entry joins this queue (server.mjs submit); the queue itself only builds the
// transaction from a locally tracked sequence number, signs it, and sends it until the network accepts it.
// Confirmation (polling for the ledger) happens after the entry has left the queue, so the next entry is
// sent while the previous one waits for its ledger (the network answers TRY_AGAIN_LATER until it closes).
import { LandError, assembleLanding, contractErrorsFromEvents, failedLandingError } from '../../packages/sdk/src/land.mjs';
import { hex } from '../../packages/sdk/src/message.mjs';
import { FairScheduler } from './fair.mjs';

/**
 * How long the queue waits before sending again after its first TRY_AGAIN_LATER (the account's previous
 * transaction is still pending); doubled after each further one of the same send, at most half a ledger
 * (talWaitMs). A send waits about one ledger for its turn, so this asks the network about four times then, not
 * ten: it is the RPC's busiest request.
 */
export const TAL_RETRY_MS = 500;
/** The wait before the `k`-th (from 1) send again after TRY_AGAIN_LATER: talRetryMs doubled, at most ledgerMs / 2. */
export function talWaitMs(k, talRetryMs = TAL_RETRY_MS, ledgerMs = LEDGER_MS) {
  return Math.min(talRetryMs * 2 ** Math.max(0, k - 1), Math.max(talRetryMs, Math.floor(ledgerMs / 2)));
}
/** The shortest ledger close time the relayer plans with (testnet's target): windows in ledgers become times with it. */
export const LEDGER_MS = 5_000;
/**
 * A landing is sent only while its signature leaves this many ledgers beyond the next one: the ledger estimate
 * reads the network a few seconds late, and the transaction carries ledger bounds (valid only up to the
 * signature's expiry), so one that still misses its ledger is dropped by the network without a fee.
 */
export const SEND_MARGIN_LEDGERS = 1;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BAD_SEQ = new Set(['txBadSeq', 'txBAD_SEQ', 'tx_bad_seq']);

export class Sender {
  constructor({ keypair, server, now = Date.now, sleep = defaultSleep, log = () => {}, ledgerMs = LEDGER_MS, talRetryMs = TAL_RETRY_MS, sendErrors = 6, resyncs = 8, pollIntervalMs = 1000, pollAttempts = 90, marginLedgers = SEND_MARGIN_LEDGERS }) {
    this.keypair = keypair;
    this.relayer = keypair.publicKey();
    this.server = server;
    this.now = now;
    this.sleep = sleep;
    this.log = log;
    this.ledgerMs = ledgerMs;
    this.talRetryMs = talRetryMs;
    this.sendErrors = sendErrors;
    this.resyncs = resyncs;
    this.pollIntervalMs = pollIntervalMs;
    this.pollAttempts = pollAttempts;
    this.marginLedgers = marginLedgers;
    /** Round-robin between visitor groups (fair.mjs: each waiting group one send a round), one transaction at a time. */
    this.queue = new FairScheduler({ concurrency: 1 });
    /** The account's sequence number as of the last transaction the network accepted from here (the next uses + 1); null: read it again. */
    this.seq = null;
    /** Moving average of the time an entry holds the queue (start of its turn to accepted), ms. */
    this.serviceMs = null;
    this.ledger = { seq: 0, at: 0 };
    /** The account's XLM (stroops) as last read, less what was sent since; null: not read. */
    this.balance = { stroops: null, readAt: null, topUpAt: null, topping: null };
    this.stats = { accepted: 0, tryAgainLater: 0, resynced: 0 };
  }

  /**
   * The network's latest ledger as an RPC answer reported it (a simulation's or a poll's latestLedger; never the
   * ledger a transaction applied in, which may be long past): the estimate below starts from the newest
   * reading, and an older one never moves it back.
   */
  observeLedger(seq) {
    if (Number.isInteger(seq) && seq > 0 && seq >= this.ledger.seq) this.ledger = { seq, at: this.now() };
  }

  /** The current ledger, estimated from the newest one seen and the shortest close time (so it never runs late); 0 before any. */
  ledgerNow() {
    if (!this.ledger.seq) return 0;
    return this.ledger.seq + Math.floor((this.now() - this.ledger.at) / this.ledgerMs);
  }

  /** What one entry is expected to hold the queue for: the moving average, never less than a ledger. */
  estimateMs() {
    return Math.max(this.ledgerMs, Math.round(this.serviceMs ?? this.ledgerMs));
  }

  async resync() {
    const a = await this.server.getAccount(this.relayer);
    this.seq = BigInt(a.sequenceNumber());
    this.stats.resynced++;
  }

  /**
   * Queues `job` ({ session, signed, sim, expiration, maxLedger, log }) for `group`; resolves when the network
   * accepted it: { hash, tx, fee }. `maxLedger`: the ledger bound the enforcing simulation `sim` was made with.
   */
  send(group, job) {
    return this.queue.enqueue(group, () => this.sendNow(job));
  }

  async seen(hash) {
    try {
      const r = await this.server.getTransaction(hash);
      return Boolean(r && r.status !== 'NOT_FOUND');
    } catch {
      return false;
    }
  }

  /**
   * Builds (from the local sequence number), signs and sends one landing until the network accepts it.
   * TRY_AGAIN_LATER (this account's previous transaction is still pending): the same envelope again after
   * talWaitMs (talRetryMs, then doubled, at most half a ledger). A dropped connection: the hash is looked up, then the same envelope again. txBadSeq: unless
   * an earlier copy of this envelope is on the ledger, the sequence number is read again and the transaction
   * built from it (a rejected envelope never applies, so only one copy of a landing can ever land: the
   * recipient's nonce is spent by the first). Never sends once the recipient's signature could no longer be
   * valid when the transaction applies, with marginLedgers to spare (ExpiredInQueue; nothing sent).
   */
  async sendNow({ session, signed, sim, expiration, maxLedger = null, log = this.log }) {
    const t0 = this.now();
    let tx = null;
    let hash = null;
    let copies = 0; // times this envelope went to the network
    let errors = 0;
    let resyncs = 0;
    let tals = 0; // TRY_AGAIN_LATER answers to this send
    for (;;) {
      const at = this.ledgerNow();
      if (at && at + 1 + this.marginLedgers > expiration) {
        throw new LandError('queue', 'ExpiredInQueue', `the recipient's signature expires at ledger ${expiration} and the network is at about ${at}: a transaction sent now might not apply before it; nothing was sent`, {
          signatureExpirationLedger: expiration,
          latestLedger: at,
        });
      }
      if (this.seq === null) {
        try {
          await this.resync();
        } catch (e) {
          throw new LandError('load-relayer', 'RelayerMissing', `cannot load relayer ${this.relayer}: ${e.message}`);
        }
      }
      if (!tx) {
        tx = assembleLanding({ session, signed, sim, sequence: this.seq, maxLedger });
        tx.sign(this.keypair);
        hash = hex(tx.hash());
        copies = 0;
      }
      let r;
      try {
        copies++;
        r = await this.server.sendTransaction(tx);
      } catch (e) {
        if (++errors > this.sendErrors) {
          throw new LandError('send', 'SendUncertain', `sendTransaction failed ${errors} times (${e.message}); transaction ${hash} may still land: look it up before building another`, { hash });
        }
        log(`send failed (${e.message}); looking up ${hash} before sending the same envelope again`);
        await this.sleep(this.talRetryMs);
        if (!(await this.seen(hash))) continue;
        r = { status: 'PENDING', hash };
      }
      if (r.status === 'PENDING' || r.status === 'DUPLICATE') break;
      if (r.status === 'TRY_AGAIN_LATER') {
        this.stats.tryAgainLater++;
        await this.sleep(talWaitMs(++tals, this.talRetryMs, this.ledgerMs));
        continue;
      }
      const code = r.errorResult?.result?.type ?? r.status;
      if (code === 'txTooLate') {
        // its time bounds passed while it waited: the same landing built again (same sequence number)
        if (++resyncs > this.resyncs) throw new LandError('send', code, `sendTransaction ERROR: ${code} ${this.resyncs} times; nothing was sent`, { hash });
        tx = null;
        continue;
      }
      if (BAD_SEQ.has(code)) {
        if (copies > 1 && (await this.seen(hash))) break; // an earlier copy of this very envelope applied
        if (++resyncs > this.resyncs) throw new LandError('send', code, `sendTransaction ERROR: ${code} after reading the relayer's sequence number ${this.resyncs} times; nothing was sent`, { hash });
        log(`send: ${code}; reading the relayer's sequence number again`);
        this.seq = null;
        tx = null;
        continue;
      }
      throw new LandError('send', code, `sendTransaction ${r.status}: ${code}`, { hash, contractCode: contractErrorsFromEvents(r.diagnosticEvents)[0], errorResult: r.errorResult?.toJson?.() });
    }
    this.seq = BigInt(tx.sequence);
    this.stats.accepted++;
    const ms = this.now() - t0;
    this.serviceMs = this.serviceMs === null ? ms : 0.7 * this.serviceMs + 0.3 * ms;
    return { hash, tx, fee: BigInt(tx.fee) };
  }

  /**
   * Polls an accepted transaction until its ledger: the getTransaction answer (SUCCESS), or throws (FAILED: its
   * reason; Timeout). `maxLedger`: the transaction's ledger bound; once the network is past it and the
   * transaction is in no ledger, it never will be (NotApplied: nothing landed, no fee charged; the account's
   * sequence number is read again, as that transaction did not use it).
   */
  async confirm(hash, { log = this.log, maxLedger = null } = {}) {
    for (let i = 0; i < this.pollAttempts; i++) {
      let r;
      try {
        r = await this.server.getTransaction(hash);
      } catch (e) {
        log(`getTransaction failed (${e.message}); polling again`);
        await this.sleep(this.pollIntervalMs);
        continue;
      }
      if (Number.isInteger(r.latestLedger)) this.observeLedger(r.latestLedger);
      if (r.status === 'NOT_FOUND' && maxLedger && Number.isInteger(r.latestLedger) && r.latestLedger >= maxLedger) {
        this.seq = null;
        throw new LandError('poll', 'NotApplied', `transaction ${hash} is in no ledger up to ${r.latestLedger}, and its ledger bound (the recipient's signature) let it apply only before ${maxLedger}: nothing landed and no fee was charged; prepare the landing again`, { hash });
      }
      if (r.status === 'SUCCESS') return r;
      if (r.status === 'FAILED') throw failedLandingError(r, hash);
      await this.sleep(this.pollIntervalMs);
    }
    this.seq = null; // it may have been dropped: read the sequence number again before the next one
    throw new LandError('poll', 'Timeout', `transaction ${hash} not seen after ${this.pollAttempts} polls`, { hash });
  }
}
