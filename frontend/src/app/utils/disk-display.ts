import type { BlockDevice, MountedDisk, NetworkMountEntry } from '../services/api.service';

export type DisplayDiskKind = 'system' | 'nvme' | 'ssd' | 'hdd' | 'usb' | 'raid' | 'network';

export interface DisplayDisk {
  id: string;
  label: string;
  mountpoint: string;
  kind: DisplayDiskKind;
  typeBadge: string;
  fsType: string;
  device: string;
  model: string | null;
  sizeBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
  removable: boolean;
  canUnmount: boolean;
  isSystem: boolean;
  isNetwork: boolean;
}

export interface DisplayNetworkDrive {
  entry: NetworkMountEntry;
  usage: MountedDisk | null;
}

const IGNORED_MOUNT_PREFIXES = [
  '/boot',
  '/efi',
  '/snap',
  '/run',
  '/sys',
  '/proc',
  '/dev',
  '/var/lib/docker',
  '/var/lib/containerd',
  '/var/lib/kubelet',
  '/var/snap',
];

const NETWORK_FS_TYPES = new Set([
  'cifs',
  'smb',
  'smb3',
  'nfs',
  'nfs4',
  'fuse.sshfs',
  'fuse.rclone',
]);

interface MatchedBlockInfo {
  node: BlockDevice;
  parent: BlockDevice;
}

function isTruthyFlag(val: boolean | number | undefined | null): boolean {
  return val === true || val === 1;
}

function isFalsyFlag(val: boolean | number | undefined | null): boolean {
  return val === false || val === 0;
}

function findBlockMatch(
  devices: BlockDevice[],
  mount: MountedDisk
): MatchedBlockInfo | null {
  for (const dev of devices) {
    const devPath = `/dev/${dev.name}`;
    const knamePath = dev.kname ? `/dev/${dev.kname}` : '';
    if (
      (dev.mountpoint && dev.mountpoint === mount.mountpoint) ||
      mount.filesystem === devPath ||
      (knamePath && mount.filesystem === knamePath)
    ) {
      return { node: dev, parent: dev };
    }
    if (dev.children && dev.children.length > 0) {
      for (const child of dev.children) {
        const childPath = `/dev/${child.name}`;
        const childKnamePath = child.kname ? `/dev/${child.kname}` : '';
        if (
          (child.mountpoint && child.mountpoint === mount.mountpoint) ||
          mount.filesystem === childPath ||
          (childKnamePath && mount.filesystem === childKnamePath)
        ) {
          return { node: child, parent: dev };
        }
        // Check nested children (e.g., LVM / RAID / LUKS)
        if (child.children && child.children.length > 0) {
          for (const grand of child.children) {
            const grandPath = `/dev/${grand.name}`;
            if (
              (grand.mountpoint && grand.mountpoint === mount.mountpoint) ||
              mount.filesystem === grandPath
            ) {
              return { node: grand, parent: dev };
            }
          }
        }
      }
    }
  }
  return null;
}

function isIgnoredMountpoint(mountpoint: string): boolean {
  if (!mountpoint) return true;
  if (mountpoint === '/') return false;
  for (const prefix of IGNORED_MOUNT_PREFIXES) {
    if (mountpoint === prefix || mountpoint.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function prettifyMountName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'Volume';
  if (/^usb-/i.test(trimmed)) {
    const devPart = trimmed.replace(/^usb-/i, '');
    return devPart ? `Disco USB (${devPart})` : 'Disco USB';
  }
  return trimmed.replace(/[_]+/g, ' ');
}

function computeFriendlyLabel(
  mount: MountedDisk,
  match: MatchedBlockInfo | null,
  kind: DisplayDiskKind
): string {
  if (mount.mountpoint === '/') {
    return 'Disco di Sistema';
  }
  if (mount.mountpoint === '/DATA') {
    const lbl = match?.node.label?.trim();
    return lbl ? `${lbl} (Dati)` : 'Archivio Dati';
  }

  const baseName = mount.mountpoint.split('/').filter(Boolean).pop() || '';
  const partLabel = match?.node.label?.trim() || match?.parent.label?.trim() || '';

  if (mount.mountpoint.startsWith('/DATA/Disks/')) {
    if (/^usb-/i.test(baseName)) {
      if (partLabel) return partLabel;
      const model = match?.parent.model?.trim();
      if (model) return model;
      return prettifyMountName(baseName);
    }
    return prettifyMountName(baseName);
  }

  if (partLabel) {
    return partLabel;
  }

  if (kind === 'usb') {
    const model = match?.parent.model?.trim();
    if (model) return model;
  }

  return prettifyMountName(baseName || mount.mountpoint);
}

export function formatDiskBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
}

export function buildDisplayDisks(
  mounts: MountedDisk[],
  blockDevices: BlockDevice[],
  networkMounts: NetworkMountEntry[] = []
): DisplayDisk[] {
  const networkMountpoints = new Set(networkMounts.map((n) => n.mountpoint));
  const seenMountpoints = new Set<string>();
  const result: DisplayDisk[] = [];

  for (const mount of mounts) {
    const mp = mount.mountpoint;
    if (!mp || seenMountpoints.has(mp) || isIgnoredMountpoint(mp)) {
      continue;
    }

    // Network mounts are displayed in their dedicated section
    if (
      networkMountpoints.has(mp) ||
      mp.startsWith('/DATA/Network/') ||
      NETWORK_FS_TYPES.has((mount.fsType || '').toLowerCase())
    ) {
      continue;
    }

    seenMountpoints.add(mp);

    const match = findBlockMatch(blockDevices, mount);
    const parentTran = (match?.parent.tran || match?.node.tran || '').toLowerCase();
    const isRemovable =
      parentTran === 'usb' ||
      isTruthyFlag(match?.parent.rm) ||
      isTruthyFlag(match?.node.rm) ||
      mp.startsWith('/DATA/Disks/usb-');

    const isRaid =
      (match?.node.type || '').startsWith('raid') ||
      (match?.parent.type || '').startsWith('raid') ||
      mount.filesystem.startsWith('/dev/md') ||
      (mount.fsType || '').toLowerCase() === 'zfs';

    let kind: DisplayDiskKind = 'hdd';
    let typeBadge = 'HDD';

    if (mp === '/') {
      kind = 'system';
      typeBadge = 'Sistema';
    } else if (isRemovable) {
      kind = 'usb';
      typeBadge = 'USB';
    } else if (isRaid) {
      kind = 'raid';
      typeBadge = (mount.fsType || '').toLowerCase() === 'zfs' ? 'ZFS' : 'RAID';
    } else if (parentTran === 'nvme' || mount.filesystem.includes('nvme')) {
      kind = 'nvme';
      typeBadge = 'NVMe';
    } else if (isFalsyFlag(match?.parent.rota) || isFalsyFlag(match?.node.rota)) {
      kind = 'ssd';
      typeBadge = 'SSD';
    } else {
      kind = 'hdd';
      typeBadge = mp === '/DATA' ? 'Dati' : 'Disco';
    }

    const label = computeFriendlyLabel(mount, match, kind);
    const model = match?.parent.model?.trim() || match?.node.model?.trim() || null;

    result.push({
      id: mp,
      label,
      mountpoint: mp,
      kind,
      typeBadge,
      fsType: (mount.fsType || '').toUpperCase(),
      device: mount.filesystem,
      model,
      sizeBytes: mount.sizeBytes,
      usedBytes: mount.usedBytes,
      availableBytes: mount.availableBytes,
      usedPercent: Math.min(100, Math.max(0, mount.usedPercent)),
      removable: isRemovable,
      canUnmount: mp.startsWith('/DATA/Disks/'),
      isSystem: mp === '/',
      isNetwork: false,
    });
  }

  // Sort: external/data disks first? Or: /DATA -> user mounted disks -> USB -> System (/)
  const rank = (d: DisplayDisk): number => {
    if (d.mountpoint === '/DATA') return 0;
    if (d.mountpoint.startsWith('/DATA/Disks/') && !d.removable) return 1;
    if (d.removable) return 2;
    if (d.isSystem) return 3;
    return 4;
  };

  result.sort((a, b) => {
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    return a.label.localeCompare(b.label);
  });

  return result;
}

export function buildDisplayNetworkDrives(
  networkMounts: NetworkMountEntry[],
  mounts: MountedDisk[]
): DisplayNetworkDrive[] {
  const byMountpoint = new Map<string, MountedDisk>();
  for (const m of mounts) {
    byMountpoint.set(m.mountpoint, m);
  }
  return networkMounts.map((entry) => ({
    entry,
    usage: byMountpoint.get(entry.mountpoint) ?? null,
  }));
}

/**
 * Returns the most specific mounted disk containing `currentPath`.
 * e.g. for `/DATA/Disks/Backup/Foto`, returns the `Backup` disk rather than `/`.
 */
export function findActiveDiskForPath(
  currentPath: string,
  disks: DisplayDisk[]
): DisplayDisk | null {
  let best: DisplayDisk | null = null;
  for (const d of disks) {
    const mp = d.mountpoint;
    const matches =
      mp === '/'
        ? currentPath.startsWith('/')
        : currentPath === mp || currentPath.startsWith(`${mp}/`);
    if (matches && (!best || mp.length > best.mountpoint.length)) {
      best = d;
    }
  }
  return best;
}

export function usageBarColorClass(usedPercent: number): string {
  if (usedPercent >= 90) return 'bg-rose-500';
  if (usedPercent >= 75) return 'bg-amber-400';
  return 'bg-sky-400';
}

export function diskAccentClasses(kind: DisplayDiskKind): {
  bg: string;
  text: string;
  badge: string;
} {
  switch (kind) {
    case 'system':
      return {
        bg: 'bg-indigo-500/15',
        text: 'text-indigo-300',
        badge: 'bg-indigo-500/15 text-indigo-300',
      };
    case 'usb':
      return {
        bg: 'bg-amber-500/15',
        text: 'text-amber-300',
        badge: 'bg-amber-500/15 text-amber-300',
      };
    case 'nvme':
    case 'ssd':
      return {
        bg: 'bg-emerald-500/15',
        text: 'text-emerald-300',
        badge: 'bg-emerald-500/15 text-emerald-300',
      };
    case 'raid':
      return {
        bg: 'bg-violet-500/15',
        text: 'text-violet-300',
        badge: 'bg-violet-500/15 text-violet-300',
      };
    case 'network':
      return {
        bg: 'bg-cyan-500/15',
        text: 'text-cyan-300',
        badge: 'bg-cyan-500/15 text-cyan-300',
      };
    default:
      return {
        bg: 'bg-sky-500/15',
        text: 'text-sky-300',
        badge: 'bg-sky-500/15 text-sky-300',
      };
  }
}
