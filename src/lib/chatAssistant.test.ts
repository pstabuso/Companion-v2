import test from 'node:test';
import assert from 'node:assert/strict';
import { __resetMemoryStateForTests, loadState } from './db';
import { runSafeChatPipeline } from './chatPipeline';
import type { Person } from './types';

// AI service unavailable (like production without GEMINI_API_KEY)
const offlineFetch = (async () =>
  new Response(JSON.stringify({ ok: false, fallback: true }), { status: 503 })) as unknown as never;

function person(id: string): Person {
  const p = loadState().people.find((x) => x.id === id);
  assert.ok(p, `seed person ${id} missing`);
  return p!;
}

async function ask(id: string, text: string) {
  return runSafeChatPipeline(person(id), text, { fetchFn: offlineFetch, skipRateLimit: true });
}

test.beforeEach(() => __resetMemoryStateForTests());

test('EXT officer gets the guest list instead of "I don\'t know"', async () => {
  const out = await ask('u-off-ext-1', 'List guests');
  assert.equal(out.kind, 'text');
  assert.match(out.reply, /^Guests \(\d+\):/);
  assert.equal(out.sentToAi, false);
});

test('participant cannot list guests', async () => {
  const out = await ask('u-p-1', 'List guests');
  assert.ok(out.refused);
  assert.doesNotMatch(out.reply, /^Guests/);
});

test('staff see their committee tickets; participants are refused', async () => {
  const staff = await ask('u-off-ext-1', "My committee's tickets");
  assert.match(staff.reply, /tickets/i);
  assert.doesNotMatch(staff.reply, /I don't know/);
  const participant = await ask('u-p-1', "My committee's tickets");
  assert.ok(participant.refused);
});

test("What's next? answers from the schedule for every role", async () => {
  for (const id of ['u-p-1', 'u-off-ext-1', 'u-head-sec']) {
    const out = await ask(id, "What's next?");
    assert.equal(out.sourceTag, 'Schedule');
    assert.doesNotMatch(out.reply, /I don't know/);
  }
});

test('Report a problem opens the report form preview', async () => {
  const out = await ask('u-off-ext-1', 'Report a problem');
  assert.equal(out.kind, 'action_preview');
  assert.equal(out.toolName, 'startReport');
});

test('participant QR and clinic answers work without AI', async () => {
  const qr = await ask('u-p-1', 'My QR');
  assert.equal(qr.kind, 'action_preview');
  assert.equal(qr.toolName, 'getMyQr');
  const clinic = await ask('u-p-1', "Where's the clinic?");
  assert.match(clinic.reply, /Clinic/);
});

test('help lists the chips for the current role', async () => {
  const out = await ask('u-off-ext-1', 'help');
  assert.match(out.reply, /EXT Officer/);
  assert.match(out.reply, /List guests/);
  const p = await ask('u-p-1', 'hi');
  assert.match(p.reply, /Participant/);
  assert.doesNotMatch(p.reply, /List guests/);
});

test('unknown question gives a helpful reply, not a dead end', async () => {
  const out = await ask('u-off-ext-1', 'zxqv blorp');
  assert.equal(out.kind, 'unsure');
  assert.match(out.reply, /Try one of these/);
});
