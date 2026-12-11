export function deviceFilesResource(deviceId: string): string {
  return JSON.stringify(["files", deviceId]);
}
