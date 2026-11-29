export const SITE_BASE=import.meta.env.BASE_URL;
export const DASHBOARD_URL=import.meta.env.VITE_DASHBOARD_URL || 'https://dash.rsrs.rs';
export const ADMIN_URL=import.meta.env.VITE_ADMIN_URL || 'https://admin.rsrs.rs';
const DOCS_ORIGIN=(import.meta.env.VITE_DOCS_URL || 'https://docs.rsrs.rs').replace(/\/+$/,'');
export const DOCS_URL=DOCS_ORIGIN;
export const docsUrl=(lang:'en'|'zh',path:string)=>`${DOCS_ORIGIN}${lang==='zh'?'/zh':''}${path.startsWith('/')?path:`/${path}`}`;
export const CLIENT_REPO_URL='https://github.com/risense-ai/respire';
export const CLIENT_RELEASES_URL=`${CLIENT_REPO_URL}/releases`;
// Pinned desktop release on the unified risense-ai/respire monorepo.
// Bump this client2-v* tag with each client2 release the website should serve.
export const CLIENT_RELEASE_TAG='client2-v2.0.0-dev.32';
export const CLIENT_RELEASE_URL=`${CLIENT_REPO_URL}/releases/tag/${CLIENT_RELEASE_TAG}`;
export const CLIENT_ASSET_MIRROR='https://gh-proxy.com/';
export const clientAssetUrl=(asset:string,mirror:boolean=false,tag:string=CLIENT_RELEASE_TAG)=>`${mirror?CLIENT_ASSET_MIRROR:''}${CLIENT_REPO_URL}/releases/download/${tag}/${asset}`;
export const downloadUrl=(lang:'en'|'zh')=>`${SITE_BASE}${lang==='zh'?'zh/':''}download/`;
export const SCULPTURE_URL=`${SITE_BASE}memory-fiber-sculpture.png`;
export const MEMORY_CLOUD_URL=`${SITE_BASE}memory-cloud.bin`;
