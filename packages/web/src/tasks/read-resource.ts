export function taskResource({ deviceId, taskId }: { deviceId: string; taskId: string }): string {
  return JSON.stringify(["tasks", deviceId, taskId]);
}
