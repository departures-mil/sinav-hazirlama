'use strict';

(function (root) {
  function rulesFrom(history = []) {
    const rules = new Map();
    for (const entry of history) {
      if (entry.choices === null) rules.delete(entry.questionId);
      else rules.set(entry.questionId, entry.choices);
    }
    return rules;
  }

  function acceptedChoices(examKey, snapshot, rules, id) {
    if (rules.has(id)) return rules.get(id);
    const answer = snapshot && Object.hasOwn(snapshot, id) ? snapshot[id] : examKey.get(id);
    return Number.isInteger(answer) && answer >= 0 ? [answer] : [];
  }

  function score(ids, answers, choicesFor) {
    const result = { c: 0, w: 0, b: 0, mu: 0, n: 0 };
    for (const id of ids) {
      const choices = choicesFor(id);
      if (!choices.length) continue;
      result.n++;
      const answer = answers[id];
      if (answer === -2) result.mu++;
      else if (answer == null || answer < 0) result.b++;
      else if (choices.includes(answer)) result.c++;
      else result.w++;
    }
    return result;
  }

  function undoChange(history, id) {
    const active = [];
    history.forEach((entry, index) => {
      if (entry.questionId !== id) return;
      if (entry.undoOf !== undefined) active.pop();
      else active.push(index);
    });
    if (!active.length) return null;
    const undoOf = active.pop();
    return { questionId: id, undoOf, choices: history[active.at(-1)]?.choices ?? null };
  }

  const api = { undoChange, rulesFrom, acceptedChoices, score };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ExamScores = api;
})(globalThis);
