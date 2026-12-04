export interface GroupParticipantInfo {
  id: string;
  isAdmin: boolean;
}

export interface NormalizedGroup {
  id: string;
  name: string;
  description?: string;
  owner?: string;
  participants: GroupParticipantInfo[];
}
