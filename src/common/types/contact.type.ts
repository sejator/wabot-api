/** Shape response GET /contacts, wajib sama persis di ketiga engine */
export interface ContactInfo {
  phone: string;
  jid: string | null;
  exists: boolean;
  name: string | null;
  profile_picture_url: string | null;
  about: string | null;
}
