'use strict';

const MAX_FORM_STEPS = 5;
const MAX_FORM_TEXT = 4000;
const MAX_FORM_OPTION = 200;
const FORM_TARGET_ROLES = {
  fill: ['textbox', 'searchbox', 'combobox'],
  selectOption: ['combobox', 'listbox'],
  setChecked: ['checkbox'],
};
const targetValues = { fill: 'text', selectOption: 'option', setChecked: 'checked' };

function text(value, limit) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
}

function validStep(step) {
  if (!step || Object.getPrototypeOf(step) !== Object.prototype || !Object.hasOwn(FORM_TARGET_ROLES, step.type)) return false;
  const { type, match } = step;
  if (Object.keys(step).some(key => !['type', 'match', targetValues[type]].includes(key))) return false;
  if (!match || Object.getPrototypeOf(match) !== Object.prototype ||
      Object.keys(match).some(key => !['name', 'role', 'context', 'frameId'].includes(key)) ||
      !text(match.name, 200) || !FORM_TARGET_ROLES[type].includes(match.role) ||
      (match.context !== undefined && !text(match.context, 200)) ||
      (match.frameId !== undefined && !text(match.frameId, 128))) return false;
  if (type === 'fill') return typeof step.text === 'string' && step.text.length <= MAX_FORM_TEXT;
  if (type === 'setChecked') return typeof step.checked === 'boolean';
  const option = step.option;
  return option && Object.getPrototypeOf(option) === Object.prototype && Object.keys(option).length === 1 &&
    (Object.hasOwn(option, 'value')
      ? typeof option.value === 'string' && option.value.length <= MAX_FORM_OPTION
      : text(option.label, MAX_FORM_OPTION));
}

function validFormBatch(steps) {
  return Array.isArray(steps) && steps.length >= 2 && steps.length <= MAX_FORM_STEPS && steps.every(validStep);
}

module.exports = { FORM_TARGET_ROLES, MAX_FORM_STEPS, MAX_FORM_TEXT, MAX_FORM_OPTION, validFormBatch };
