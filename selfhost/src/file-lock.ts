/**
 * A lock file shared between processes: created with O_EXCL, holding the
 * holder's pid, removed by its holder. A lock older than LOCK_STALE_MS was
 * left by a holder that crashed and is taken over. Holders keep it only for a
 * few small writes and renames, never across a download or anything slow.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const LOCK_STALE_MS = 10_000;
/** Longer than LOCK_STALE_MS, so a waiter always outlasts a crashed holder's lock. */
export const LOCK_WAIT_MS = 12_000;

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Take over a stale lock: move it aside under a unique name, and put it
 * back if it turned out to be a fresh one another holder just took. */
function breakStaleLock(lock: string): void {
	const aside = `${lock}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.stale`;
	try { fs.renameSync(lock, aside); } catch { return; }
	try {
		if (Date.now() - fs.statSync(aside).mtimeMs <= LOCK_STALE_MS) {
			try { fs.linkSync(aside, lock); } catch { /* another holder has it now */ }
		}
	} finally {
		fs.rmSync(aside, { force: true });
	}
}

export interface LockOptions {
	/** false: call `busy` at once when the lock is held, instead of waiting. */
	wait?: boolean;
	/** The error when the lock is held and `wait` is false. */
	busy?: () => Error;
	/** The error when the lock is still held after LOCK_WAIT_MS. */
	timedOut: () => Error;
}

/** Run `fn` holding `lock`, creating its folder when needed. */
export function withFileLock<T>(lock: string, fn: () => T, options: LockOptions): T {
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	const deadline = Date.now() + LOCK_WAIT_MS;
	let fd: number | undefined;
	while (fd === undefined) {
		try {
			fd = fs.openSync(lock, "wx", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let age = 0;
			try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
			if (age > LOCK_STALE_MS) { breakStaleLock(lock); continue; }
			if (options.wait === false) throw (options.busy ?? options.timedOut)();
			if (Date.now() > deadline) throw options.timedOut();
			sleepSync(15);
		}
	}
	const held = fs.fstatSync(fd).ino;
	try {
		fs.writeSync(fd, `${process.pid}\n`);
		return fn();
	} finally {
		fs.closeSync(fd);
		// Only remove our own lock, never one a later holder took over.
		try { if (fs.statSync(lock).ino === held) fs.rmSync(lock, { force: true }); } catch { /* already gone */ }
	}
}
