import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MemoService } from "../src/features/memo.js";
import { runMigration } from "../src/migration/index.js";
import { openStore } from "../src/store.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "stickman-legacy-"));
  const source = join(root, "old");
  const database = join(root, "new.sqlite");
  for (const dir of ["Memo", "User", "Keyword", "Judge"])
    mkdirSync(join(source, dir), { recursive: true });
  return { root, source, database, guild: "123456789012345678", apply: false, skipIssues: false };
}

const i32 = (value: number) => {
  const result = Buffer.alloc(4);
  result.writeInt32LE(value);
  return result;
};
const u64 = (value: bigint) => {
  const result = Buffer.alloc(8);
  result.writeBigUInt64LE(value);
  return result;
};
const bstring = (value: string) => {
  const encoded = Buffer.from(value);
  const prefix: number[] = [];
  let count = encoded.length;
  while (count > 127) {
    prefix.push((count & 127) | 128);
    count >>>= 7;
  }
  prefix.push(count);
  return Buffer.concat([Buffer.from(prefix), encoded]);
};

test("preview creates nothing; apply imports source formats including a deleted memo and large IDs", async (t) => {
  const o = fixture();
  t.after(() => rmSync(o.root, { recursive: true, force: true }));
  const id = 12345678901234567890n;
  const level = 9007199254740993n;
  const body = "첫 줄\r\n둘째 줄";
  const name = "한글 프로필".repeat(20);
  writeFileSync(join(o.source, "Memo/삭제됨.5.rev"), `삭제됨\r\n5\r\n${body}`);
  writeFileSync(join(o.source, "Memo/삭제됨.bak"), `삭제됨\r\n5\r\n${body}`);
  writeFileSync(
    join(o.source, `User/${id}.dat`),
    Buffer.concat([u64(id), bstring(name), u64(level), i32(235)]),
  );
  writeFileSync(
    join(o.source, `Keyword/${id}.dat`),
    Buffer.concat([u64(id), i32(1), bstring("한글")]),
  );
  writeFileSync(
    join(o.source, "Judge/punish.dat"),
    Buffer.concat([i32(1), u64(id), u64(3155378975999999999n), i32(2)]),
  );
  writeFileSync(join(o.source, "status.txt"), "작품 보기\r\n");
  const preview = await runMigration(o);
  assert.equal(preview.applied, false);
  assert.equal(preview.blocked, false);
  assert.equal(preview.summary.memo.insert, 1);
  assert.equal(existsSync(o.database), false);
  const result = await runMigration({ ...o, apply: true });
  assert.equal(result.applied, true);
  const db = new DatabaseSync(o.database, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT deleted FROM memo").get()?.deleted, 1);
    assert.equal(db.prepare("SELECT body FROM memo_revision").get()?.body, body);
    assert.equal(
      db.prepare("SELECT level FROM profile WHERE user=?").get(id.toString())?.level,
      level.toString(),
    );
    assert.equal(db.prepare("SELECT description FROM profile").get()?.description, name);
    assert.equal(db.prepare("SELECT word FROM keyword").get()?.word, "한글");
    assert.equal(db.prepare("SELECT state FROM punishment").get()?.state, "pending_review");
    assert.equal(db.prepare("SELECT until FROM punishment").get()?.until, null);
    assert.equal(db.prepare("SELECT text FROM presence").get()?.text, "작품 보기");
  } finally {
    db.close();
  }
  const again = await runMigration({ ...o, apply: true });
  assert.equal(again.applied, false);
  assert.equal(again.summary.memo.identical, 1);
  assert.equal(again.summary.profile.identical, 1);
  const writable = openStore(o.database);
  try {
    const memos = new MemoService(writable, o.guild);
    assert.equal(memos.resolve("삭제됨").kind, "missing");
    assert.equal(memos.write("삭제됨", "", "restore"), 6);
    assert.equal(memos.current("삭제됨")?.body, body);
    assert.equal(memos.current("삭제됨")?.deleted, 0);
  } finally {
    writable.close();
  }
});

test("conflict and damaged input never overwrite; explicit partial apply produces a restorable backup", async (t) => {
  const o = fixture();
  t.after(() => rmSync(o.root, { recursive: true, force: true }));
  const db = openStore(o.database);
  db.prepare(
    "INSERT INTO memo(guild,title,revision,body,deleted,updated_at) VALUES(?,?,0,?,0,?)",
  ).run(o.guild, "conflict", "newer", new Date().toISOString());
  db.close();
  writeFileSync(join(o.source, "Memo/conflict.txt"), "conflict\n0\nold");
  writeFileSync(join(o.source, "Memo/valid.txt"), "valid\n0\nfirst");
  writeFileSync(join(o.source, "User/123.dat"), Buffer.from([0, 1]));
  const blocked = await runMigration({ ...o, apply: true });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.applied, false);
  assert.equal(blocked.issues.length, 2);
  const applied = await runMigration({ ...o, apply: true, skipIssues: true });
  assert.equal(applied.applied, true);
  assert.ok(applied.backupPath);
  const saved = new DatabaseSync(applied.backupPath, { readOnly: true });
  const after = new DatabaseSync(o.database, { readOnly: true });
  try {
    assert.equal(saved.prepare("SELECT COUNT(*) AS n FROM memo").get()?.n, 1);
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM memo").get()?.n, 2);
    assert.equal(
      after.prepare("SELECT body FROM memo WHERE title='conflict'").get()?.body,
      "newer",
    );
  } finally {
    saved.close();
    after.close();
  }
});

test("empty sources and destinations inside the old folder are rejected", async (t) => {
  const o = fixture();
  t.after(() => rmSync(o.root, { recursive: true, force: true }));
  await assert.rejects(runMigration(o), /인식할 파일/);
  await assert.rejects(
    runMigration({ ...o, database: join(o.source, "data", "unsafe.sqlite") }),
    /폴더 밖/,
  );
});

test("a failed target insert rolls back all accepted changes", async (t) => {
  const o = fixture();
  t.after(() => rmSync(o.root, { recursive: true, force: true }));
  const setup = openStore(o.database);
  setup.exec(
    "CREATE TRIGGER reject_presence BEFORE INSERT ON presence BEGIN SELECT RAISE(ABORT, 'test failure'); END",
  );
  setup.close();
  writeFileSync(join(o.source, "Memo/valid.txt"), "valid\n0\nfirst");
  writeFileSync(join(o.source, "status.txt"), "reject");
  await assert.rejects(runMigration({ ...o, apply: true }), /test failure/);
  const after = new DatabaseSync(o.database, { readOnly: true });
  try {
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM memo").get()?.n, 0);
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM memo_revision").get()?.n, 0);
  } finally {
    after.close();
  }
});
