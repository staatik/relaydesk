import test from 'node:test';
import assert from 'node:assert/strict';
import {gradeSummary} from '../lib/pull/grades.mjs';

test('peer averages give each reviewer equal weight and keep unobserved factors ungraded',()=>{
  const reviews=[
    {by:'A',scores:{trust:5,honesty:4}},
    {by:'A',scores:{trust:5,honesty:2}},
    {by:'B',scores:{trust:1,humor:3}}
  ];
  const result=gradeSummary(reviews);
  assert.equal(result.average,3);
  assert.deepEqual(result.factors.trust,{average:3,peers:2});
  assert.deepEqual(result.factors.honesty,{average:3,peers:1});
  assert.deepEqual(result.factors.depth,{average:null,peers:0});
  assert.equal(result.peers,2);
  assert.equal(gradeSummary([]).average,null);
});
