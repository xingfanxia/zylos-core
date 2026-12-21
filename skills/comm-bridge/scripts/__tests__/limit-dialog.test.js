import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CLIPPED_TITLE,
  classifyLimitDialog,
  detectModal,
  findPromptY,
  readTmuxInputState,
} from '../tmux-input-state.js';
import * as fx from './fixtures/claude-dialogs.js';

function stateFor(capture, x, y) {
  return readTmuxInputState({
    sessionName: 'claude-user-pan',
    execFileSyncImpl: () => `${capture}\n${fx.cursorLine(x, y)}\n`,
  });
}

describe('classifyLimitDialog', () => {
  it('classifies the live mid-session Fable limit dialog', () => {
    assert.deepEqual(classifyLimitDialog(fx.FABLE_LIMIT_LIVE),
      { kind: 'fable_limit', text: "You've reached your Fable limit" });
  });

  it('classifies the dialog when it is drawn above a still-visible composer', () => {
    assert.equal(classifyLimitDialog(fx.FABLE_LIMIT_ABOVE_COMPOSER)?.kind, 'fable_limit');
  });

  it('classifies the pre-send usage-credits offer as credits_offer', () => {
    assert.deepEqual(classifyLimitDialog(fx.CREDITS_OFFER_LIVE),
      { kind: 'credits_offer', text: 'Claude Fable 5.2 now uses usage credits' });
  });

  it('classifies the dialog while it is still checking credits (no select yet)', () => {
    assert.equal(classifyLimitDialog(fx.CREDITS_CHECKING_LIVE)?.kind, 'fable_limit');
  });

  it('does not classify the same words quoted in conversation output', () => {
    assert.equal(classifyLimitDialog(fx.QUOTED_LIMIT_TEXT), null);
    assert.equal(detectModal(fx.QUOTED_LIMIT_TEXT), null);
  });

  it('does not classify an answered dialog left higher up on screen', () => {
    assert.equal(classifyLimitDialog(fx.SCROLLED_PAST_DIALOG), null);
    assert.equal(detectModal(fx.SCROLLED_PAST_DIALOG), null);
  });

  it('does not classify a bare keyword line without dialog structure', () => {
    const capture = ["⏺ API Error: You've reached your Fable limit.", '', ...fx.PLAIN_COMPOSER.split('\n')].join('\n');
    assert.equal(classifyLimitDialog(capture), null);
  });

  it('leaves unknown and permission dialogs unclassified', () => {
    assert.equal(classifyLimitDialog(fx.UNKNOWN_DIALOG_LIVE), null);
    assert.equal(classifyLimitDialog(fx.PERMISSION_PROMPT_LIVE), null);
    assert.equal(classifyLimitDialog(''), null);
    assert.equal(classifyLimitDialog(null), null);
  });
});

describe('detectModal', () => {
  it('reports a dialog with unknown wording as an unknown modal (wording miss still blocks)', () => {
    assert.deepEqual(detectModal(fx.UNKNOWN_DIALOG_LIVE), { kind: 'unknown', text: 'Something new needs your answer' });
  });

  it('recognizes a tool permission prompt', () => {
    assert.equal(detectModal(fx.PERMISSION_PROMPT_LIVE)?.kind, 'permission');
  });

  it('reports a bare select list at the bottom when no composer is on screen', () => {
    const capture = ['⏺ Pick one', '', '  ❯ Alpha', '    Beta'].join('\n');
    assert.equal(detectModal(capture)?.kind, 'unknown');
  });

  it('keeps the /usage overlay a modal', () => {
    assert.equal(detectModal('Settings:  Status   Config   Usage\n\nEsc to cancel')?.kind, 'usage_overlay');
  });

  it('reports nothing for a plain composer or a working session', () => {
    assert.equal(detectModal(fx.PLAIN_COMPOSER), null);
    const working = ['⏺ Bash(sleep 5)', '  ⎿  Running…', '', '✻ Thinking… (esc to interrupt)', '', ...fx.PLAIN_COMPOSER.split('\n').slice(4)].join('\n');
    assert.equal(detectModal(working), null);
  });
});

describe('select row vs composer', () => {
  it('never takes an indented select row for the composer prompt', () => {
    const capture = ['  ❯ Switch to Opus 5.5 and continue', '    Request usage credits from your admin'].join('\n');
    assert.equal(findPromptY(capture), -1);
  });

  it('reads a live dialog as no usable composer even with the cursor on the select row', () => {
    const lines = fx.FABLE_LIMIT_LIVE.split('\n');
    const selectY = lines.findIndex((line) => line.includes('❯ Switch'));
    const state = stateFor(fx.FABLE_LIMIT_LIVE, 2, selectY);
    assert.equal(state.promptVisible, false);
    assert.equal(state.inputState, 'indeterminate');
    assert.equal(state.modal.kind, 'fable_limit');
  });

  it('reads the dialog-above-composer layout as modal, not as an empty composer', () => {
    const lines = fx.FABLE_LIMIT_ABOVE_COMPOSER.split('\n');
    const promptY = lines.findIndex((line) => line.startsWith('❯ '));
    const state = stateFor(fx.FABLE_LIMIT_ABOVE_COMPOSER, 2, promptY);
    assert.equal(state.promptVisible, false);
    assert.equal(state.inputState, 'indeterminate');
    assert.equal(state.modal.kind, 'fable_limit');
  });

  it('still reads a plain composer exactly as before', () => {
    const empty = stateFor(fx.PLAIN_COMPOSER, 2, fx.PLAIN_COMPOSER_PROMPT_Y);
    assert.equal(empty.modal, null);
    assert.equal(empty.promptVisible, true);
    assert.equal(empty.inputState, 'empty');
    const typed = stateFor(fx.COMPOSER_WITH_TEXT, 19, fx.PLAIN_COMPOSER_PROMPT_Y);
    assert.equal(typed.modal, null);
    assert.equal(typed.inputState, 'has_content');
  });

  it('skips modal detection when asked (non-Claude runtimes)', () => {
    const state = readTmuxInputState({
      sessionName: 'codex-main', detectModals: false,
      execFileSyncImpl: () => `${fx.UNKNOWN_DIALOG_LIVE}\n${fx.cursorLine(2, 1)}\n`,
    });
    assert.equal(state.modal, null);
  });
});

describe('dialog identity, not wording (Astra #5)', () => {
  it('a permission prompt for echo "You\'ve reached your Fable limit" is a permission prompt', () => {
    assert.equal(detectModal(fx.PERMISSION_ECHO_LIMIT)?.kind, 'permission');
    assert.equal(classifyLimitDialog(fx.PERMISSION_ECHO_LIMIT), null);
  });

  it('limit wording inside a diff preview leaves an edit prompt a permission prompt', () => {
    assert.equal(detectModal(fx.PERMISSION_DIFF_LIMIT)?.kind, 'permission');
    assert.equal(classifyLimitDialog(fx.PERMISSION_DIFF_LIMIT), null);
  });

  it('limit wording in an AskUserQuestion-style select is an unknown modal, not the limit dialog', () => {
    assert.equal(detectModal(fx.ASK_QUESTION_LIMIT)?.kind, 'unknown');
    assert.equal(classifyLimitDialog(fx.ASK_QUESTION_LIMIT), null);
  });

  it('limit wording in tool output above an unrelated bare select is an unknown modal', () => {
    assert.equal(detectModal(fx.TOOL_OUTPUT_ABOVE_SELECT)?.kind, 'unknown');
    assert.equal(classifyLimitDialog(fx.TOOL_OUTPUT_ABOVE_SELECT), null);
  });

  it('limit wording in tool output above a real permission prompt leaves it a permission prompt', () => {
    assert.equal(detectModal(fx.TOOL_OUTPUT_ABOVE_PERMISSION)?.kind, 'permission');
    assert.equal(classifyLimitDialog(fx.TOOL_OUTPUT_ABOVE_PERMISSION), null);
  });

  it('a limit-titled dialog with numbered (non-limit) options is not the limit dialog', () => {
    // ASK_QUESTION_LIMIT carries the exact limit title; its numbered option set decides.
    assert.ok(fx.ASK_QUESTION_LIMIT.split('\n').includes("  You've reached your Fable limit"));
    assert.equal(classifyLimitDialog(fx.ASK_QUESTION_LIMIT), null);
  });
});


// 2026-11-18 user-pan: the CLI 2.1.326 dangerous-command prompt read as kind
// 'unknown' titled "│ Dangerous rm …". The dashed rules framing the command
// start at column 0 and were taken for transcript rows, so the scan never
// reached the pane divider and the prompt read as an untitled select list.
// A permission prompt is now identified positively (guide row last, numbered
// Yes/No options, question row, divider), dashed rules accepted only there.
describe('CLI 2.1.326 dangerous-command prompt', () => {
  const withoutId = ({ id, ...rest }) => rest;
  const expected = { kind: 'permission', text: 'Bash command', notice: fx.DANGEROUS_RM_NOTICE };

  it('is a permission prompt titled by its title row, with the safety notice kept apart', () => {
    assert.deepEqual(withoutId(detectModal(fx.DANGEROUS_RM_PROMPT)), expected);
    assert.match(detectModal(fx.DANGEROUS_RM_PROMPT).id, /^[0-9a-f]{16}$/);
  });

  it('is the same prompt, with the same id, while the CLI draws and counts down its auto-block line', () => {
    assert.deepEqual(withoutId(detectModal(fx.DANGEROUS_RM_PROMPT_COUNTDOWN)), expected);
    const id = detectModal(fx.DANGEROUS_RM_PROMPT).id;
    assert.equal(detectModal(fx.DANGEROUS_RM_PROMPT_COUNTDOWN).id, id);
    assert.equal(detectModal(fx.DANGEROUS_RM_PROMPT_COUNTDOWN.replace('in 1:58', 'in 0:07')).id, id);
  });

  it('a prompt for another command in the same pane has another id', () => {
    const other = detectModal(fx.DANGEROUS_RM_PROMPT.replaceAll('rm -f $D/*', 'rm -f $E/*'));
    assert.equal(other.kind, 'permission');
    assert.notEqual(other.id, detectModal(fx.DANGEROUS_RM_PROMPT).id);
  });

  it('is the same prompt at 160 columns, where the notice is one row', () => {
    assert.deepEqual(withoutId(detectModal(fx.DANGEROUS_RM_PROMPT_WIDE)), expected);
  });

  it('owns the keyboard: no composer is read while it is up', () => {
    const lines = fx.DANGEROUS_RM_PROMPT.split('\n');
    const state = stateFor(fx.DANGEROUS_RM_PROMPT, 1, lines.findIndex((line) => line.includes('❯ 1. Yes')));
    assert.equal(state.modal.kind, 'permission');
    assert.equal(state.promptVisible, false);
  });

  it('a permission prompt without a notice row has no notice', () => {
    assert.deepEqual(withoutId(detectModal(fx.PERMISSION_PROMPT_LIVE)), { kind: 'permission', text: 'Bash command' });
  });
});

// 2026-12-21, user-pan: the guide row changed order and case, both prompts read
// as 'unknown', and nothing ever cancelled the background agent's.
describe('CLI 2.1.354 permission prompts', () => {
  const withoutId = ({ id, ...rest }) => rest;

  it('a background agent\'s prompt is a permission prompt titled without the key hint', () => {
    assert.deepEqual(withoutId(detectModal(fx.AGENT_RM_PROMPT_2_1_354)),
      { kind: 'permission', text: 'Bash command · from the general-purpose agent', notice: fx.DANGEROUS_RM_NOTICE });
  });

  it('the session\'s own prompt is one too, and keeps its id through the countdown', () => {
    const modal = detectModal(fx.MAIN_RM_PROMPT_2_1_354);
    assert.deepEqual(withoutId(modal), { kind: 'permission', text: 'Bash command', notice: fx.DANGEROUS_RM_NOTICE });
    assert.equal(detectModal(fx.MAIN_RM_PROMPT_2_1_354.replace('in 2:00', 'in 0:09')).id, modal.id);
  });

  it('a long command that makes the prompt fill the screen: still found, its rows kept out of the reason', () => {
    const modal = detectModal(fx.AGENT_LONG_COMMAND_PROMPT);
    assert.equal(modal.kind, 'permission');
    assert.equal(modal.text, 'Bash command · from the general-purpose agent');
    assert.match(modal.notice, /^Dangerous rm operation on '\.\.\/out\/\*'/);
  });

  it('a prompt taller than the screen is found without its title; the same rows without the clip row are not', () => {
    const modal = detectModal(fx.AGENT_CLIPPED_PROMPT);
    assert.deepEqual(withoutId(modal), { kind: 'permission', text: CLIPPED_TITLE, notice: fx.DANGEROUS_RM_NOTICE });
    assert.notEqual(detectModal(fx.AGENT_CLIPPED_PROMPT.replace(/^.*more lines$/m, ''))?.kind, 'permission');
  });

  it('a last row that only mentions the keys is not the guide', () => {
    const guide = / tab to amend .*$/;
    for (const row of [' press esc to cancel', ' tab to amend', ' tab to amend · esc to cancel the job']) {
      assert.notEqual(detectModal(fx.MAIN_RM_PROMPT_2_1_354.replace(guide, row))?.kind, 'permission', row);
    }
  });
});

describe('a permission prompt is identified positively, never by elimination', () => {
  it('a benign menu printed above an ordinary composer is no modal (as on base)', () => {
    assert.equal(detectModal(fx.BENIGN_MENU_ABOVE_COMPOSER), null);
    const lines = fx.BENIGN_MENU_ABOVE_COMPOSER.split('\n');
    const state = stateFor(fx.BENIGN_MENU_ABOVE_COMPOSER, 2, lines.findLastIndex((line) => line.startsWith('❯')));
    assert.equal(state.modal, null);
    assert.equal(state.inputState, 'empty');
  });

  it('dashed rules quoted in transcript output above a live composer are no dialog', () => {
    const capture = ['⏺ Here is the frame:', '╌'.repeat(80), '  rm -f x', '╌'.repeat(80), '', ...fx.PLAIN_COMPOSER.split('\n')].join('\n');
    assert.equal(detectModal(capture), null);
  });

  it('the prompt\'s rows quoted above a live composer are not a prompt', () => {
    const quoted = [...fx.DANGEROUS_RM_PROMPT.trimEnd().split('\n'), '', ...fx.PLAIN_COMPOSER.split('\n')].join('\n');
    assert.notEqual(detectModal(quoted)?.kind, 'permission');
  });

  it('without its guide row last, its question, a Yes and a No, or its divider, it is not a permission prompt', () => {
    const lines = fx.DANGEROUS_RM_PROMPT.trimEnd().split('\n');
    const variants = {
      noGuide: lines.filter((l) => !l.includes('Esc to cancel')),
      noQuestion: lines.filter((l) => !l.includes('Do you want')),
      noNo: lines.map((l) => l.replace('2. No', '2. Later')),
      noYes: lines.map((l) => l.replace('1. Yes', '1. Sure')),
      twoFocused: lines.map((l) => l.replace('   2. No', ' ❯ 2. No')),
      noDivider: lines.map((l) => (/^─+$/.test(l) ? '' : l)),
      textAtColumnZero: lines.map((l) => (l === ' rm -f $D/*' ? 'rm -f $D/*' : l)),
    };
    for (const [name, rows] of Object.entries(variants)) {
      assert.notEqual(detectModal(rows.join('\n'))?.kind, 'permission', name);
    }
  });

  it('an AskUserQuestion select asking "Do you want …?" with Yes/No options is not a permission prompt', () => {
    const ask = ['⏺ Asking', '', fx.RULE, '  Deploy now?', '', '  Do you want to deploy?', '  ❯ 1. Yes',
      '    2. No', '', '  Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
    assert.equal(detectModal(ask)?.kind, 'unknown');
  });
});
