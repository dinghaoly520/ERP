import type { Participant } from './api/announcement';

/** 投标情况同 IP 标红（2026-12-08 用户裁定）：同一 IP 出现在 ≥2 家**不同**供应商的
 *  任一操作（下载/意向/递交）即视为共用，展示面把它标红。
 *  null 不参与比较；同一家供应商多个操作同 IP 不算共用。 */
export function collectSharedIps(
  suppliers: Pick<Participant, 'supplierName' | 'lastDownloadIp' | 'confirmedIp' | 'submittedIp'>[],
): Set<string> {
  const owners = new Map<string, Set<string>>();
  for (const s of suppliers) {
    const ips = new Set(
      [s.lastDownloadIp, s.confirmedIp, s.submittedIp].filter((v): v is string => !!v),
    );
    for (const ip of ips) {
      let names = owners.get(ip);
      if (!names) {
        names = new Set<string>();
        owners.set(ip, names);
      }
      names.add(s.supplierName);
    }
  }
  return new Set(
    [...owners].filter(([, names]) => names.size >= 2).map(([ip]) => ip),
  );
}
