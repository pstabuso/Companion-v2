import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCalendarSyncPayload, sendCalendarSync } from './calendarSync';
import { createSeedState } from './seed';

const seedEvent = () => JSON.parse(JSON.stringify(createSeedState().event));

describe('calendarSync payload', () => {
  it('full sync sends every segment and only public fields', () => {
    const ev = seedEvent();
    ev.wifiPassword = 'TopSecretPassword123!';
    ev.segments[0].techNotes = 'INTERNAL tech note';
    const payload = buildCalendarSyncPayload(null, ev)!;
    assert.equal(payload.mode, 'full');
    assert.equal(payload.upserts.length, ev.segments.length);
    assert.deepEqual(payload.deletes, []);
    const text = JSON.stringify(payload);
    assert.ok(!text.includes('TopSecretPassword123!'));
    assert.ok(!text.includes('INTERNAL tech note'));
    assert.ok(!text.includes('techNotes'));
    assert.ok(!text.includes('@'), 'no emails in payload');
  });

  it('returns null when no calendar-relevant field changed', () => {
    const prev = seedEvent();
    const next = seedEvent();
    next.wifiPassword = 'changed';
    next.segments[0].techNotes = 'changed';
    next.dressCode = 'changed';
    assert.equal(buildCalendarSyncPayload(prev, next), null);
  });

  it('sends only the moved segment on a room change', () => {
    const prev = seedEvent();
    const next = seedEvent();
    next.segments[1].room = 'Room 105';
    const payload = buildCalendarSyncPayload(prev, next)!;
    assert.equal(payload.mode, 'changes');
    assert.equal(payload.upserts.length, 1);
    assert.equal(payload.upserts[0].segmentId, prev.segments[1].id);
    assert.equal(payload.upserts[0].room, 'Room 105');
  });

  it('reports removed and added segments', () => {
    const prev = seedEvent();
    const next = seedEvent();
    const removed = next.segments.pop();
    next.segments.push({ id: 'seg-new', title: 'Bonus talk', startTime: '17:00', endTime: '17:30', room: 'Hall', techNotes: '' });
    const payload = buildCalendarSyncPayload(prev, next)!;
    assert.deepEqual(payload.deletes, [removed.id]);
    assert.deepEqual(payload.upserts.map((u) => u.segmentId), ['seg-new']);
  });

  it('resends every segment when the event date changes', () => {
    const prev = seedEvent();
    const next = seedEvent();
    next.date = '2027-03-02';
    const payload = buildCalendarSyncPayload(prev, next)!;
    assert.equal(payload.upserts.length, next.segments.length);
  });

  it('never touches the network outside the browser', async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      return new Response('{}');
    }) as typeof fetch;
    const res = await sendCalendarSync(buildCalendarSyncPayload(null, seedEvent())!, fakeFetch);
    assert.equal(called, false);
    assert.equal(res.ok, false);
  });
});
