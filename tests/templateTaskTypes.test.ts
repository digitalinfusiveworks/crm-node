import test from 'node:test';
import assert from 'node:assert/strict';
import { isTaskTypeAllowed, typeNotAllowedMessage } from '../src/config/projectTemplates';

// Standard projects are Task + Bug; Software ('it') projects also get Story + Epic.

test('a Standard project allows task, bug and subtask only', () => {
  for (const t of ['task', 'bug', 'subtask']) assert.equal(isTaskTypeAllowed('standard', t), true, t);
  for (const t of ['story', 'epic']) assert.equal(isTaskTypeAllowed('standard', t), false, t);
});

test('a Software project allows every type', () => {
  for (const t of ['task', 'bug', 'subtask', 'story', 'epic']) assert.equal(isTaskTypeAllowed('it', t), true, t);
});

test('an unknown or missing template is treated as Standard', () => {
  assert.equal(isTaskTypeAllowed(undefined, 'epic'), false);
  assert.equal(isTaskTypeAllowed('weird', 'story'), false);
});

test('the refusal message names the type and points to Task or Bug', () => {
  assert.match(typeNotAllowedMessage('epic'), /Epic/);
  assert.match(typeNotAllowedMessage('story'), /Task or Bug/);
});
