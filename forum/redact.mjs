export function excerpt(value, limit) {
  return String(value ?? '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '[代码已省略]')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, '[已遮盖]')
    .replace(/https?:\/\/[^\s<>"'`]+|(?:[a-z]:[\\/]|\/(?:home|Users)\/)[^\s<>"'`]+/gi, '[地址已省略]')
    .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi, '[凭据已遮盖]')
    .replace(
      /(?:authorization|(?:api[-_ ]?)?key|token|password|cookie|bearer|密钥|密码)\s*[:"'= ]+[^\s,;]+/gi,
      '[凭据已遮盖]',
    )
    .replace(
      /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:sk-|gh[pousr]_|ghp_|pit_|eyJ)[\w.-]{6,}|[\w.-]{32,}/gi,
      '[已遮盖]',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}
