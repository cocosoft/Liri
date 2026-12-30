import type { ShellCapability, ShellKind } from './shellContract';

const CAPABILITIES: Record<ShellKind, ShellCapability> = {
  'posix-bash': {
    shell: 'posix-bash',
    displayName: 'bash',
    supportsPipelines: true,
    supportsControlFlow: 'full',
    supportsRedirection: false,
    supportsCommandSubstitution: false,
    supportsPosixBuiltins: true,
    supportsPowerShellCmdlets: false,
  },
  'windows-cmd': {
    shell: 'windows-cmd',
    displayName: 'cmd.exe',
    supportsPipelines: true,
    supportsControlFlow: 'none',
    supportsRedirection: false,
    supportsCommandSubstitution: false,
    supportsPosixBuiltins: false,
    supportsPowerShellCmdlets: false,
  },
  powershell: {
    shell: 'powershell',
    displayName: 'Windows PowerShell',
    supportsPipelines: true,
    supportsControlFlow: 'readonly-ast',
    supportsRedirection: false,
    supportsCommandSubstitution: false,
    supportsPosixBuiltins: false,
    supportsPowerShellCmdlets: true,
  },
  pwsh: {
    shell: 'pwsh',
    displayName: 'PowerShell',
    supportsPipelines: true,
    supportsControlFlow: 'readonly-ast',
    supportsRedirection: false,
    supportsCommandSubstitution: false,
    supportsPosixBuiltins: false,
    supportsPowerShellCmdlets: true,
  },
};

export function getShellCapability(kind: ShellKind): ShellCapability {
  const capability = CAPABILITIES[kind];
  if (!capability) {
    throw new Error(`Unsupported shell kind: ${String(kind)}`);
  }
  return { ...capability };
}

export function shellDisplayName(kind: ShellKind): string {
  return getShellCapability(kind).displayName;
}

export function isShellKind(value: unknown): value is ShellKind {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(CAPABILITIES, value)
  );
}

export function listShellCapabilities(): ShellCapability[] {
  return Object.keys(CAPABILITIES).map((kind) =>
    getShellCapability(kind as ShellKind)
  );
}
