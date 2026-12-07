export {
  canonicalizeCloudQrUrl,
  renderCloudShareQrSvg as renderLocalCloudQrSvg,
} from "@pressmake/cloud-contract/share-qr";

export interface ValidatedCloudQrPair {
  readonly canonicalUrl: string;
  readonly qrSvg: string;
}
