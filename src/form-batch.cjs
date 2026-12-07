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

function validateStepError(step, index) {
  if (!step || Object.getPrototypeOf(step) !== Object.prototype || typeof step.type !== 'string') {
    return `Step ${index + 1} must be an action object with a valid type.`;
  }
  const { type } = step;
  if (type === 'waitFor') {
    return (step.condition && typeof step.condition === 'object') ? null : `Step ${index + 1} (waitFor) requires a condition object.`;
  }
  if (type === 'press') {
    if (typeof step.key !== 'string' || !step.key.length || step.key.length > 32) {
      return `Step ${index + 1} (press) requires a key string of 1-32 characters.`;
    }
    if (step.ref !== undefined && !text(step.ref, 64)) return `Step ${index + 1} (press) has an invalid ref.`;
    return null;
  }
  if (type === 'click') {
    if (step.match) {
      if (step.match && typeof step.match === 'object' && typeof step.match.role === 'string' && !FORM_TARGET_ROLES.click.includes(step.match.role)) {
        return `Unsupported match.role "${step.match.role}" for click in batch (step ${index + 1}). Allowed roles: ${FORM_TARGET_ROLES.click.join(', ')}.`;
      }
      return validMatch(step.match, FORM_TARGET_ROLES.click)
        ? null
        : `Step ${index + 1} (click) requires a valid match { name, role } or { ref, revision }.`;
    }
    return (text(step.ref, 64) && text(step.revision, 128))
      ? null
      : `Step ${index + 1} (click) requires either match { name, role } or both ref and revision.`;
  }
  if (!Object.hasOwn(targetValues, type)) {
    return `Unsupported batch step type "${type}" at step ${index + 1}. Supported types: fill, selectOption, setChecked, click, press, waitFor.`;
  }
  if (step.ref === undefined) {
    if (step.match && typeof step.match === 'object' && typeof step.match.role === 'string' && !FORM_TARGET_ROLES[type].includes(step.match.role)) {
      return `Unsupported match.role "${step.match.role}" for ${type} in batch (step ${index + 1}). Allowed roles: ${FORM_TARGET_ROLES[type].join(', ')}.`;
    }
  }
  return validStep(step) ? null : `Invalid ${type} parameters at step ${index + 1} in batch.`;
}

function validateFormBatchError(steps) {
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > MAX_FORM_STEPS) {
    return `A multi-step batch requires 2-${MAX_FORM_STEPS} valid steps.`;
  }
  for (let i = 0; i < steps.length; i++) {
    const err = validateStepError(steps[i], i);
    if (err) return err;
  }
  return null;
}

function validFormBatch(steps) {
  return Array.isArray(steps) && steps.length >= 2 && steps.length <= MAX_FORM_STEPS && steps.every(validStep);
}

module.exports = { FORM_TARGET_ROLES, MAX_FORM_STEPS, MAX_FORM_TEXT, MAX_FORM_OPTION, validFormBatch, validateFormBatchError };
