'use strict';

const MAX_FORM_STEPS = 8;
const MAX_FORM_TEXT = 4000;
const MAX_FORM_OPTION = 200;
const FORM_TARGET_ROLES = {
  fill: ['textbox', 'searchbox', 'combobox'],
  selectOption: ['combobox', 'listbox'],
  setChecked: ['checkbox', 'switch'],
  click: ['button', 'link', 'tab', 'menuitem', 'option', 'radio', 'switch', 'disclosuretriangle'],
};
const targetValues = { fill: 'text', selectOption: 'option', setChecked: 'checked' };

function text(value, limit) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
}

function validMatch(match, allowedRoles) {
  return Boolean(match && Object.getPrototypeOf(match) === Object.prototype &&
    !Object.keys(match).some(key => !['name', 'role', 'context', 'frameId'].includes(key)) &&
    text(match.name, 200) && allowedRoles.includes(match.role) &&
    (match.context === undefined || text(match.context, 200)) &&
    (match.frameId === undefined || text(match.frameId, 128)));
}

function validStep(step) {
  if (!step || Object.getPrototypeOf(step) !== Object.prototype || typeof step.type !== 'string') return false;
  const { type } = step;

  // Extended micro-pipeline steps (#33): waitFor and press
  if (type === 'waitFor') {
    return Boolean(step.condition && typeof step.condition === 'object');
  }
  if (type === 'press') {
    return typeof step.key === 'string' && step.key.length > 0 && step.key.length <= 32 &&
      (step.ref === undefined || text(step.ref, 64));
  }
  if (type === 'click') {
    if (step.match) return validMatch(step.match, FORM_TARGET_ROLES.click);
    return text(step.ref, 64) && text(step.revision, 128);
  }
  if (!Object.hasOwn(targetValues, type)) return false;

  // Classic exact-name form edit step OR ref+revision form edit step
  if (step.ref !== undefined) {
    if (!text(step.ref, 64) || !text(step.revision, 128)) return false;
  } else {
    if (Object.keys(step).some(key => !['type', 'match', targetValues[type]].includes(key))) return false;
    if (!validMatch(step.match, FORM_TARGET_ROLES[type])) return false;
  }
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
