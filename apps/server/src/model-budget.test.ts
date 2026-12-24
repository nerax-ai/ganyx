import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModelBudget } from './model-budget';

test('parallel model calls reserve from one Run budget before either response finishes', () => {
  const budget = new ModelBudget(10_000, true);
  const first = budget.reserve(1000), second = budget.reserve(1000);
  assert.equal(first.maxOutputTokens, 4096);
  assert.equal(second.maxOutputTokens, 3904);
  assert.throws(() => budget.reserve(1), { code: 'budget_exceeded' });
  assert.deepEqual(first.record(1000, 10), { inputTokens: 1000, outputTokens: 10, estimated: false });
  const third = budget.reserve(1000);
  assert.equal(third.maxOutputTokens, 3086, 'only confirmed unused reservation becomes available');
  second.record(1000, 20); third.record(1000, 30);
  first.close(); second.close(); third.close();
  assert.deepEqual(budget.usage, { inputTokens: 3000, outputTokens: 60, estimated: false });
});

test('missing usage and interrupted requests consume their reservation instead of becoming free retries', () => {
  const budget = new ModelBudget(5000), first = budget.reserve(1000);
  first.close(); first.close();
  assert.deepEqual(budget.usage, { inputTokens: 1000, outputTokens: 4000, estimated: true });
  assert.throws(() => budget.reserve(1), { code: 'budget_exceeded' });
  const missing = new ModelBudget(5000), call = missing.reserve(1000);
  call.record(0, 0); call.close();
  assert.deepEqual(missing.usage, budget.usage, 'upstream 0/0 is not proof of a free request');
});

test('invalid or repeated upstream usage cannot release a reservation or double-charge the Run', () => {
  for (const usage of [[-1, 1], [1, NaN], [Infinity, 1], [1, 0.5]]) {
    const budget = new ModelBudget(5000), call = budget.reserve(1000);
    assert.throws(() => call.record(...usage as [number, number]), { code: 'invalid_model_usage' });
    call.close();
    assert.deepEqual(budget.usage, { inputTokens: 1000, outputTokens: 4000, estimated: true });
  }
  const budget = new ModelBudget(5000), call = budget.reserve(1000);
  call.record(1000, 20);
  assert.throws(() => call.record(1000, 20), { code: 'invalid_model_usage' });
  call.close();
  assert.deepEqual(budget.usage, { inputTokens: 1000, outputTokens: 20, estimated: false });
});

test('actual usage beyond the shared Run budget is an explicit failure, not a successful over-budget result', () => {
  const budget = new ModelBudget(5000), call = budget.reserve(1000);
  assert.throws(() => call.record(4900, 200), { code: 'budget_exceeded' });
  call.close();
  assert.deepEqual(budget.usage, { inputTokens: 4900, outputTokens: 200, estimated: false });
  assert.throws(() => budget.reserve(1), { code: 'budget_exceeded' });
});

test('partial usage retains the measured component and estimates only the missing component', () => {
  assert.deepEqual(new ModelBudget(5000).reserve(1000).record(undefined, 17), { inputTokens: 1000, outputTokens: 17, estimated: true });
  assert.deepEqual(new ModelBudget(5000).reserve(1000).record(850), { inputTokens: 850, outputTokens: 4000, estimated: true });
  assert.deepEqual(new ModelBudget(5000).reserve(1000).record(850, 0), { inputTokens: 850, outputTokens: 0, estimated: false });
  assert.throws(() => new ModelBudget(5000).reserve(1000).record(undefined, 4800), { code: 'budget_exceeded' });
});

test('a larger serial Run budget permits long output while retaining capacity for the next model turn', () => {
  assert.equal(new ModelBudget(8192).reserve(1000).maxOutputTokens, 4096);
  const budget = new ModelBudget(16384);
  const first = budget.reserve(1000);
  assert.equal(first.maxOutputTokens, 8192);
  first.record(1000, 5400);
  const second = budget.reserve(6300);
  assert.equal(second.maxOutputTokens, 3684);
  assert.throws(() => budget.reserve(1), { code: 'budget_exceeded' });
  second.close();
});
