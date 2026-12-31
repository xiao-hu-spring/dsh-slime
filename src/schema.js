import { SlimeError } from './errors.js'

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function typeMatches(expected, value) {
  const types = Array.isArray(expected) ? expected : [expected]
  for (const type of types) {
    if (type === 'null' && value === null) return true
    if (type === 'array' && Array.isArray(value)) return true
    if (type === 'object' && isObject(value)) return true
    if (type === 'string' && typeof value === 'string') return true
    if (type === 'boolean' && typeof value === 'boolean') return true
    if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) return true
    if (type === 'integer' && Number.isInteger(value)) return true
  }
  return false
}

function validateNode(schema, value, path, errors) {
  if (schema === true) return
  if (schema === false) {
    errors.push(`${path} is not allowed`)
    return
  }
  if (!isObject(schema)) {
    errors.push(`${path} has an invalid schema`)
    return
  }

  if (hasOwn(schema, 'const') && !sameValue(value, schema.const)) {
    errors.push(`${path} must equal ${JSON.stringify(schema.const)}`)
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => sameValue(item, value))) {
    errors.push(`${path} must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(', ')}`)
  }

  if (Array.isArray(schema.allOf)) {
    for (const child of schema.allOf) validateNode(child, value, path, errors)
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((child) => {
      const local = []
      validateNode(child, value, path, local)
      return local.length === 0
    })
    if (!matched) errors.push(`${path} must match at least one allowed schema`)
  }
  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter((child) => {
      const local = []
      validateNode(child, value, path, local)
      return local.length === 0
    }).length
    if (matched !== 1) errors.push(`${path} must match exactly one allowed schema`)
  }
  if (hasOwn(schema, 'not')) {
    const local = []
    validateNode(schema.not, value, path, local)
    if (local.length === 0) errors.push(`${path} matches a forbidden schema`)
  }

  if (schema.type !== undefined) {
    if (!typeMatches(schema.type, value)) {
      errors.push(`${path} must be ${Array.isArray(schema.type) ? schema.type.join(' or ') : schema.type}`)
      return
    }
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path} must have at least ${schema.minLength} characters`)
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path} must have at most ${schema.maxLength} characters`)
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path} must match ${schema.pattern}`)
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path} must be at least ${schema.minimum}`)
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path} must be at most ${schema.maximum}`)
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      errors.push(`${path} must be greater than ${schema.exclusiveMinimum}`)
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      errors.push(`${path} must be less than ${schema.exclusiveMaximum}`)
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path} must contain at least ${schema.minItems} items`)
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${path} must contain at most ${schema.maxItems} items`)
    }
    if (schema.items !== undefined) {
      value.forEach((item, index) => validateNode(schema.items, item, `${path}[${index}]`, errors))
    }
  }

  if (isObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!hasOwn(value, key)) errors.push(`${path}.${key} is required`)
      }
    }
    if (isObject(schema.properties)) {
      for (const [key, childSchema] of Object.entries(schema.properties)) {
        if (hasOwn(value, key)) validateNode(childSchema, value[key], `${path}.${key}`, errors)
      }
    }
    if (schema.additionalProperties === false) {
      const allowed = isObject(schema.properties) ? new Set(Object.keys(schema.properties)) : new Set()
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) errors.push(`${path}.${key} is not allowed`)
      }
    } else if (isObject(schema.additionalProperties)) {
      const allowed = isObject(schema.properties) ? new Set(Object.keys(schema.properties)) : new Set()
      for (const [key, child] of Object.entries(value)) {
        if (!allowed.has(key)) validateNode(schema.additionalProperties, child, `${path}.${key}`, errors)
      }
    }
  }
}

export function schemaErrors(schema, value, path = '$') {
  const errors = []
  validateNode(schema, value, path, errors)
  return errors
}

export function assertSchema(schema, value, { path = '$', message = 'Value does not match schema' } = {}) {
  const errors = schemaErrors(schema, value, path)
  if (errors.length > 0) {
    throw new SlimeError('validation_failed', message, { path, errors })
  }
  return value
}
