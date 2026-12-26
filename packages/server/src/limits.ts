export const serverLimits = {
  writeIds: 32_768,
  writeReceiptBytes: 8 * 1024 * 1024,
  loginLifetime: 30 * 86400_000,
  channelsPerDevice: 128,
  reportIdLength: 128,
  setupTokenLifetime: 30 * 60_000,
  bindingLifetime: 10 * 60_000,
} as const;
