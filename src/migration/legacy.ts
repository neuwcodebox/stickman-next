import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

type RecordOf<K extends string, D> = { kind: K; key: string; data: D; file: string };

export type LegacyRecord =
  | RecordOf<
      "memo",
      { title: string; revision: number; body: string; modifiedAt: string; current: boolean }
    >
  | RecordOf<"profile", { userId: string; description: string; level: string; xp: number }>
  | RecordOf<"keyword", { userId: string; keyword: string }>
  | RecordOf<
      "punishment",
      { userId: string; originalExpiry: string; forever: boolean; count: number }
    >
  | RecordOf<"status", { text: string }>;

export interface ScanResult {
  records: LegacyRecord[];
  issues: { file: string; reason: string }[];
  missing: string[];
  files: number;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Binary {
  private offset = 0;
  private readonly bytes: Buffer;
  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }
  private take(n: number): Buffer {
    if (n < 0 || n > this.bytes.length - this.offset) throw new Error("잘린 바이너리 레코드");
    const start = this.offset;
    this.offset += n;
    return this.bytes.subarray(start, this.offset);
  }
  int(): number {
    return this.take(4).readInt32LE();
  }
  id(): string {
    return this.take(8).readBigUInt64LE().toString();
  }
  signed64(): bigint {
    return this.take(8).readBigInt64LE();
  }
  count(minimumRecordBytes: number): number {
    const count = this.int();
    if (count < 0 || count > Math.floor((this.bytes.length - this.offset) / minimumRecordBytes)) {
      throw new Error("잘못된 레코드 개수");
    }
    return count;
  }
  string(): string {
    let size = 0;
    for (let i = 0; i < 5; i++) {
      const byte = this.take(1)[0] ?? 0;
      if (i === 4 && byte > 7) throw new Error("잘못된 문자열 길이");
      size += (byte & 127) * 2 ** (7 * i);
      if (byte < 128) return utf8.decode(this.take(size));
    }
    throw new Error("잘못된 문자열 길이");
  }
  finish(): void {
    if (this.offset !== this.bytes.length)
      throw new Error("바이너리 끝에 예상하지 않은 데이터가 있음");
  }
}

const identity = (filename: string, binary: Binary): string => {
  const id = binary.id();
  if (filename !== `${id}.dat`) throw new Error("파일명과 사용자 ID가 일치하지 않음");
  return id;
};

export function scanLegacy(input: string): ScanResult {
  const root = resolve(input);
  if (!lstatSync(root).isDirectory()) throw new Error("기존 봇 실행 폴더의 경로를 지정하세요.");
  const result: ScanResult = { records: [], issues: [], missing: [], files: 0 };
  const read = (path: string, parse: (buffer: Buffer, mtime: string) => LegacyRecord[]) => {
    try {
      const stat = lstatSync(join(root, path));
      if (!stat.isFile()) throw new Error("일반 파일이 아님");
      result.files++;
      result.records.push(...parse(readFileSync(join(root, path)), stat.mtime.toISOString()));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        result.missing.push(path);
      } else {
        result.issues.push({
          file: path,
          reason: error instanceof Error ? error.message : "파일을 읽을 수 없음",
        });
      }
    }
  };
  const list = (dir: string, extension: RegExp, visit: (name: string, path: string) => void) => {
    try {
      if (!lstatSync(join(root, dir)).isDirectory()) throw new Error("일반 디렉터리가 아님");
      for (const name of readdirSync(join(root, dir)).sort()) {
        if (extension.test(name)) visit(name, `${dir}/${name}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") result.missing.push(dir);
      else result.issues.push({ file: dir, reason: "데이터 디렉터리를 읽을 수 없음" });
    }
  };
  list("Memo", /\.(txt|bak|rev)$/, (_name, file) =>
    read(file, (buffer, modifiedAt) => {
      const match = /^([^\r\n]+)\r?\n(\d+)\r?\n([\s\S]*)$/.exec(
        utf8.decode(buffer).replace(/^\uFEFF/, ""),
      );
      if (!match) throw new Error("메모 제목 또는 리비전 헤더가 잘못됨");
      const [, title = "", number, body = ""] = match;
      const revision = Number(number);
      if (!Number.isSafeInteger(revision)) throw new Error("메모 리비전 범위를 초과함");
      return [
        {
          kind: "memo",
          key: JSON.stringify([title, revision]),
          file,
          data: { title, revision, body, modifiedAt, current: file.endsWith(".txt") },
        },
      ];
    }),
  );
  list("User", /\.dat$/, (name, file) =>
    read(file, (buffer) => {
      const binary = new Binary(buffer);
      const userId = identity(name, binary);
      const description = binary.string();
      const level = binary.id();
      const xp = binary.int();
      binary.finish();
      if (xp < 0) throw new Error("잘못된 경험치");
      return [{ kind: "profile", key: userId, file, data: { userId, description, level, xp } }];
    }),
  );
  list("Keyword", /\.dat$/, (name, file) =>
    read(file, (buffer) => {
      const binary = new Binary(buffer);
      const userId = identity(name, binary);
      const count = binary.count(1);
      const rows: LegacyRecord[] = [];
      for (let i = 0; i < count; i++) {
        const keyword = binary.string();
        rows.push({
          kind: "keyword",
          key: JSON.stringify([userId, keyword]),
          file,
          data: { userId, keyword },
        });
      }
      binary.finish();
      return rows;
    }),
  );
  list("Judge", /^punish\.dat$/, (_name, file) =>
    read(file, (buffer) => {
      const binary = new Binary(buffer);
      const count = binary.count(20);
      const rows: LegacyRecord[] = [];
      for (let i = 0; i < count; i++) {
        const userId = binary.id();
        const expiry = binary.signed64();
        const count = binary.int();
        if (count < 0) throw new Error("잘못된 제재 횟수");
        rows.push({
          kind: "punishment",
          key: userId,
          file,
          data: {
            userId,
            originalExpiry: expiry.toString(),
            forever: expiry === 3155378975999999999n,
            count,
          },
        });
      }
      binary.finish();
      return rows;
    }),
  );
  read("status.txt", (buffer) =>
    utf8
      .decode(buffer)
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((value) => ({ kind: "status", key: value, file: "status.txt", data: { text: value } })),
  );
  return result;
}
