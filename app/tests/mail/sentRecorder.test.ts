/**
 * 已发送记录 sent.json 健壮性：非数组/损坏 JSON 返回空数组，
 * 损坏文件在写入前备份，数组内非法条目过滤。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getSentMails,
  recordSentMail,
} from '@openliri/office/doc/officeSentRecorder';

let home: string | null = null;
let prevHome: string | undefined;

function setupHome(): string {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-sent-recorder-'));
  prevHome = process.env.LIRI_HOME;
  process.env.LIRI_HOME = home;
  const officeDir = path.join(home, 'office');
  fs.mkdirSync(officeDir, { recursive: true });
  return officeDir;
}

afterEach(() => {
  if (prevHome === undefined) delete process.env.LIRI_HOME;
  else process.env.LIRI_HOME = prevHome;
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = null;
  prevHome = undefined;
});

describe('已发送记录 sent.json 健壮性', () => {
  it('非数组 JSON / 损坏 JSON ⇒ getSentMails 返回 []', () => {
    const officeDir = setupHome();
    const sentPath = path.join(officeDir, 'sent.json');

    fs.writeFileSync(sentPath, '{}', 'utf8');
    expect(getSentMails()).toEqual([]);

    fs.writeFileSync(sentPath, '{broken', 'utf8');
    expect(getSentMails()).toEqual([]);
  });

  it('recordSentMail：损坏文件先备份再覆盖，新记录可读', () => {
    const officeDir = setupHome();
    const sentPath = path.join(officeDir, 'sent.json');
    fs.writeFileSync(sentPath, '{}', 'utf8');

    recordSentMail({
      to: 'a@x.com',
      subject: '主题',
      messageId: 'm-1',
    });

    const backups = fs
      .readdirSync(officeDir)
      .filter(
        (name) => name.startsWith('sent.json.corrupt-') && name.endsWith('.bak')
      );
    expect(backups).toHaveLength(1);
    const mails = getSentMails();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.messageId).toBe('m-1');
  });

  it('数组混入非法条目 ⇒ 仅返回合法条目', () => {
    const officeDir = setupHome();
    const sentPath = path.join(officeDir, 'sent.json');
    fs.writeFileSync(
      sentPath,
      JSON.stringify([
        {
          messageId: 'm-1',
          to: 'a@x.com',
          subject: '主题',
          sentAt: '2026-01-01T00:00:00.000Z',
        },
        { bad: true },
        'not-an-entry',
      ]),
      'utf8'
    );

    const mails = getSentMails();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.messageId).toBe('m-1');
  });
});
