const PATH_SEPARATORS = /[\\/]+/;

export function projectDisplayName(projectPath: string): string {
  const segments = projectPath.split(PATH_SEPARATORS).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? 'Unknown';
}
