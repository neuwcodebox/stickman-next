import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoService } from "../src/features/memo.js";
import { openStore } from "../src/store.js";

test("recent memos survive reopening SQLite and list each live title once", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "stickman-recent-"));
  const path = join(directory, "test.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const before = openStore(path);
  try {
    const memos = new MemoService(before, "1");
    before
      .prepare("INSERT INTO memo VALUES (?, ?, ?, ?, ?, ?)")
      .run("1", "이관한 메모", 7, 0, "이전 데이터", "2020-01-01T00:00:00.000Z");
    memos.write("편집한 메모", "첫 버전", "set");
    memos.write("편집한 메모", "둘째 버전", "set");
    memos.write("삭제한 메모", "내용", "set");
    memos.write("삭제한 메모", "", "delete");
    new MemoService(before, "2").write("다른 길드", "내용", "set");
    assert.equal(memos.list("", true).length, 2);
  } finally {
    before.close();
  }

  const reopened = openStore(path);
  try {
    const results = new MemoService(reopened, "1").list("", true);
    assert.deepEqual(
      results.map(({ title, revision }) => [title, revision]),
      [
        ["편집한 메모", 1],
        ["이관한 메모", 7],
      ],
    );
  } finally {
    reopened.close();
  }
});
