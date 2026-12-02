import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareAssistRanking, sortAssistRanking } from '../ai-assist-rank';

test('资格审查不通过的排在最后，哪怕它总分最高', () => {
  const sorted = sortAssistRanking([
    { id: 'c', qualificationStatus: '不通过', totalScore: 100 },
    { id: 'a', qualificationStatus: '通过', totalScore: 98 },
    { id: 'b', qualificationStatus: '通过', totalScore: 99.4 },
  ]);
  assert.deepEqual(sorted.map((b) => b.id), ['b', 'a', 'c']);
});

test('都没有被挡下时按总分从高到低；待审查、空状态、字符串数字都按正常算', () => {
  const sorted = sortAssistRanking([
    { id: 'x', qualificationStatus: '待审查', totalScore: '80' },
    { id: 'y', qualificationStatus: null, totalScore: 90 },
    { id: 'z', qualificationStatus: '通过', totalScore: 85 },
  ]);
  assert.deepEqual(sorted.map((b) => b.id), ['y', 'z', 'x']);
});

test('不通过的之间也按总分排；不改动传入的数组', () => {
  const input = [
    { id: 'p', qualificationStatus: '不通过', totalScore: 70 },
    { id: 'q', qualificationStatus: '不通过', totalScore: 75 },
    { id: 'r', qualificationStatus: '通过', totalScore: 60 },
  ];
  assert.deepEqual(sortAssistRanking(input).map((b) => b.id), ['r', 'q', 'p']);
  assert.deepEqual(input.map((b) => b.id), ['p', 'q', 'r']);
  assert.ok(compareAssistRanking({ qualificationStatus: '通过', totalScore: 1 }, { qualificationStatus: '不通过', totalScore: 99 }) < 0);
});
