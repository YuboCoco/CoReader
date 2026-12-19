import assert from 'node:assert/strict';
import test from 'node:test';
import { wideReaderCard } from '../src/renderer/reader-card-width.mjs';

test('reader cards use usable width and hysteresis around a square frame', () => {
  for (const height of [900, 720, 680]) assert.equal(wideReaderCard(false, 720, height, 600), false);
  assert.equal(wideReaderCard(false, 720, 600, 600), true);
  assert.equal(wideReaderCard(true, 720, 680, 600), true);
  assert.equal(wideReaderCard(true, 720, 720, 600), false);
  assert.equal(wideReaderCard(true, 720, 0, 600), true);
  for (const usableWidth of [519, 520, 521]) {
    assert.equal(wideReaderCard(false, 900, 400, usableWidth), usableWidth >= 520);
  }
  assert.equal(wideReaderCard(false, 430, 220, 302, 302), true);
  assert.equal(wideReaderCard(false, 430, 220, 301, 302), false);
  assert.equal(wideReaderCard(true, 430, 450, 390, 302), false);
});
