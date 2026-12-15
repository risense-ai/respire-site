import {
  SITE_BASE,
  CLIENT_REPO_URL,
  CLIENT_RELEASES_URL,
  RELEASES_MANIFEST_URL,
  DEFAULT_MIRROR_PREFIX,
  bootstrapInstallerUrl,
  applyMirrorPrefix,
  docsUrl,
} from '../destinations';
import {useState,useEffect} from 'react';
import {Apple,AppWindow,Terminal,Download,Copy,Check,Cpu,ShieldCheck,ChevronDown} from 'lucide-react';

type Lang='en'|'zh';
type Os='darwin'|'windows'|'linux';
type Arch='amd64'|'arm64';
type ManifestTarget={url:string;sha256:string;size:number;kind:string};
type ManifestMirror={id:string;prefix:string};
type ReleaseManifest={
  schemaVersion:number;
  channel:string;
  version:string;
  tag:string;
  publishedAt:string;
  mirrors?:ManifestMirror[];
  targets:Record<string,ManifestTarget>;
};
type BootstrapChoice={os:Os;file:string;label:{en:string;zh:string};note:{en:string;zh:string}};

const BOOTSTRAP_INSTALLERS:Record<Os,BootstrapChoice>={
  windows:{
    os:'windows',
    file:'Respire-Setup.exe',
    label:{en:'Download Respire for Windows',zh:'下载 Respire（Windows 安装器）'},
    note:{en:'~3 MB online bootstrapper · auto-detects x64 / ARM64 and races mirrors',zh:'约 3 MB 在线引导安装器 · 自动识别 x64 / ARM64 并优选镜像'},
  },
  darwin:{
    os:'darwin',
    file:'Respire-Installer.dmg',
    label:{en:'Download Respire for macOS',zh:'下载 Respire（macOS 安装器）'},
    note:{en:'Universal DMG (Apple silicon & Intel) · signed & notarized online bootstrapper',zh:'通用 DMG（Apple 芯片与 Intel）· 已签名公证在线引导安装器'},
  },
  linux:{
    os:'linux',
    file:'respire-installer-linux-amd64',
    label:{en:'Download Respire for Linux',zh:'下载 Respire（Linux 安装器）'},
    note:{en:'Lightweight online bootstrapper · installs to ~/.local/bin with desktop entry',zh:'轻量在线引导安装器 · 安装至 ~/.local/bin 并创建桌面入口'},
  },
};

const OS_ICONS={darwin:Apple,windows:AppWindow,linux:Terminal} as const;
const OS_META:{os:Os;name:{en:string;zh:string};requires:{en:string;zh:string};steps:{en:string[];zh:string[]}}[]=[
  {os:'darwin',name:{en:'macOS',zh:'macOS'},requires:{en:'macOS 12 or later (Universal: Apple silicon & Intel)',zh:'macOS 12 或更高（通用版：Apple 芯片与 Intel）'},
   steps:{en:['Open Respire-Installer.dmg and run Respire-Installer.','It races mirrors, verifies SHA-256 against rsrs.rs, and installs Respire.app into Applications.','First launch installs or reuses the rsrs runtime while keeping ~/.rsrs intact.'],
          zh:['打开 Respire-Installer.dmg 并运行 Respire-Installer。','安装器会自动测速镜像、按 rsrs.rs 校验 SHA-256，并将 Respire.app 安装到「应用程序」。','首次启动自动安装或复用已有 rsrs 运行时，保留 ~/.rsrs 本地数据。']}},
  {os:'windows',name:{en:'Windows',zh:'Windows'},requires:{en:'Windows 10 or later, Microsoft Edge WebView2',zh:'Windows 10 或更高，需 Microsoft Edge WebView2'},
   steps:{en:['Run Respire-Setup.exe. It detects x64 or ARM64 automatically and installs per user under LocalAppData.','No administrator password is required; uninstalling preserves ~/.rsrs and all memory.','Prefer a direct CLI install? Use the PowerShell one-liner above.'],
          zh:['运行 Respire-Setup.exe，自动识别 x64 或 ARM64 并按用户安装到 LocalAppData。','无需管理员密码；卸载不会删除 ~/.rsrs 与记忆数据。','更喜欢命令行？可直接使用上方的 PowerShell 一键安装命令。']}},
  {os:'linux',name:{en:'Linux',zh:'Linux'},requires:{en:'GTK 3, WebKitGTK 4.1 and X11 libraries (glibc 2.35+)',zh:'GTK 3、WebKitGTK 4.1 与 X11 库（glibc 2.35+）'},
   steps:{en:['Make the downloaded installer executable (chmod +x) and run it, or use the curl one-liner.','It installs the desktop app to ~/.local/bin and registers a desktop entry.'],
          zh:['为下载的安装器赋予执行权限（chmod +x）后运行，或使用上方 curl 一键安装命令。','将安装桌面端到 ~/.local/bin 并注册桌面入口。']}},
];

export function detectOS(ua:string):Os|null{
  if(/Windows/i.test(ua))return 'windows';
  if(/Mac OS X|Macintosh/i.test(ua))return 'darwin';
  if(/Linux|X11/i.test(ua)&&!/Android|iPhone|iPad/i.test(ua))return 'linux';
  return null;
}

function detectLinuxArch(ua:string,archParam:string|null):Arch{
  if(archParam==='arm64')return 'arm64';
  if(archParam==='amd64')return 'amd64';
  return /aarch64|arm64/i.test(ua)?'arm64':'amd64';
}

function formatSize(bytes:number){return bytes>=1073741824?`${(bytes/1073741824).toFixed(1)} GB`:`${Math.round(bytes/1048576)} MB`;}
function fileNameFromUrl(url:string){return url.split('/').pop()||url;}
function Mark({small=false}:{small?:boolean}){return <svg className={small?'mark small':'mark'} viewBox="0 0 52 44" aria-hidden="true"><path d="M3 23C10 22 9 6 18 7S32 40 41 36c4-2 6-8 8-12" fill="none" stroke="currentColor" strokeWidth="1.7"/><path d="M3 25C9 14 13 10 19 14s11 24 20 20c5-2 7-6 10-9" fill="none" stroke="#a93021" strokeWidth="1.4"/></svg>}

export default function DownloadApp({initialLang}:{initialLang?:Lang}={}){
  const [lang,setLang]=useState<Lang>(()=>{
    if(initialLang)return initialLang;
    if(typeof window==='undefined')return 'en';
    return new URLSearchParams(window.location.search).get('lang')==='zh'||window.location.pathname.includes('/zh/')?'zh':'en';
  });
  const [mirror,setMirror]=useState(false);
  const [os,setOs]=useState<Os|null>(null);
  const [linuxArch,setLinuxArch]=useState<Arch>('amd64');
  const [detected,setDetected]=useState(false);
  const [manifest,setManifest]=useState<ReleaseManifest|null>(null);
  const [manifestStatus,setManifestStatus]=useState<'loading'|'loaded'|'error'>('loading');
  const [copiedCmd,setCopiedCmd]=useState<string|null>(null);

  const t=(a:string,b:string)=>lang==='en'?a:b;
  useEffect(()=>{document.documentElement.lang=lang==='zh'?'zh-CN':'en';},[lang]);
  useEffect(()=>{
    const params=new URLSearchParams(window.location.search);
    const osParam=params.get('os');
    const archParam=params.get('arch');
    const resolvedOs=osParam==='windows'||osParam==='darwin'||osParam==='linux'?osParam:detectOS(window.navigator.userAgent);
    setOs(resolvedOs);
    setLinuxArch(detectLinuxArch(window.navigator.userAgent,archParam));
    setDetected(true);
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),8000);
    fetch(RELEASES_MANIFEST_URL,{signal:controller.signal,headers:{Accept:'application/json'}})
      .then(r=>r.ok?r.json():null)
      .then((data:ReleaseManifest|null)=>{
        if(data?.schemaVersion===1&&data?.targets){setManifest(data);setManifestStatus('loaded');}
        else setManifestStatus('error');
      })
      .catch(()=>{setManifestStatus('error');});
    return()=>{clearTimeout(timer);controller.abort();};
  },[]);

  const changeLang=(next:Lang)=>{
    setLang(next);
    if(window.location.pathname.endsWith('.html')){const url=new URL(window.location.href);if(next==='zh')url.searchParams.set('lang','zh');else url.searchParams.delete('lang');window.history.replaceState(null,'',url);}
    else window.location.assign(next==='zh'?`${SITE_BASE}zh/download/`:`${SITE_BASE}download/`);
  };

  const primaryBootstrapFile=os==='linux'?(linuxArch==='arm64'?'respire-installer-linux-arm64':'respire-installer-linux-amd64'):os?BOOTSTRAP_INSTALLERS[os].file:null;
  const primaryChoice=os?BOOTSTRAP_INSTALLERS[os]:null;
  const cliCommand=os==='windows'?'irm https://rsrs.rs/install.ps1 | iex':'curl -fsSL https://rsrs.rs/install.sh | sh';
  const mirrorPrefix=manifest?.mirrors?.[0]?.prefix??DEFAULT_MIRROR_PREFIX;
  const mirrorHost=(()=>{try{return new URL(mirrorPrefix).host;}catch{return 'mirror';}})();
  const resolveUrl=(url:string)=>mirror?applyMirrorPrefix(url,mirrorPrefix):url;
  const targetEntries=Object.entries(manifest?.targets??{});
  const shaSumsUrl=manifest?.tag?resolveUrl(`${CLIENT_REPO_URL}/releases/download/${manifest.tag}/SHA256SUMS`):`${CLIENT_RELEASES_URL}`;
  const releaseNotesUrl=manifest?.tag?`${CLIENT_RELEASES_URL}/tag/${manifest.tag}`:CLIENT_RELEASES_URL;

  const copyCommand=async(cmd:string)=>{
    try{
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      setTimeout(()=>setCopiedCmd(prev=>prev===cmd?null:prev),2000);
    }catch{}
  };

  return <div className={'download-page '+(lang==='zh'?'zh':'')}>
    <a href="#main" className="skip-link">{lang==='en'?'Skip to content':'跳转到内容'}</a>
    <header className="site-header download-header">
      <a className="logo" href={SITE_BASE} aria-label="Respire home"><Mark/><span>respire<span className="logo-period">.</span></span></a>
      <div className="header-actions">
        <div className="language" aria-label={lang==='en'?'Language':'语言'}><button aria-pressed={lang==='en'} onClick={()=>changeLang('en')}>EN</button><span>/</span><button aria-pressed={lang==='zh'} onClick={()=>changeLang('zh')}>中文</button></div>
        <a className="header-login" href={SITE_BASE}>{t('Back to rsrs.rs','返回首页')}</a>
        <a className="button small dark" href={docsUrl(lang,'/')} target="_blank" rel="noopener noreferrer">{t('Docs','文档')}</a>
      </div>
    </header>
    <main className="download-main" id="main">
      <section className="download-hero">
        <div className="section-kicker"><span>{t('DESKTOP CLIENT','桌面客户端')}</span><span>{manifest?.tag??'latest'}</span></div>
        <h1>{t('Download Respire','下载 Respire')}<br/><em>{t('for your desktop.','装进你的桌面。')}</em></h1>
        <p className="download-lede">{t('One lightweight online installer for macOS, Windows and Linux. It picks the fastest mirror, verifies SHA-256, keeps your memory under ~/.rsrs, and needs no Node.js, Go, npm or Rust.','一个轻量在线安装器，覆盖 macOS、Windows 与 Linux。自动优选镜像并校验 SHA-256，记忆数据保存在 ~/.rsrs，无需安装 Node.js、Go、npm 或 Rust。')}</p>

        {primaryChoice&&primaryBootstrapFile?<div className="download-recommend" data-download-recommend data-bootstrap-os={primaryChoice.os} data-bootstrap-asset={primaryBootstrapFile}>
          <div className="download-recommend-info">
            <span className="micro">{t('DETECTED SYSTEM','检测到的系统')} · {primaryChoice.os.toUpperCase()}</span>
            <strong className="download-file">{primaryBootstrapFile}</strong>
            <span className="download-group-requirement">{t(primaryChoice.note.en,primaryChoice.note.zh)}</span>
            {os==='linux'&&<span className="download-arch-switch">
              {t('Other Linux architecture: ','其他 Linux 架构：')}
              <a href={bootstrapInstallerUrl(linuxArch==='arm64'?'respire-installer-linux-amd64':'respire-installer-linux-arm64')} data-bootstrap-link>{linuxArch==='arm64'?'x86_64 (amd64)':'ARM64'}</a>
            </span>}
          </div>
          <a className="button dark" href={bootstrapInstallerUrl(primaryBootstrapFile)} data-bootstrap-link data-asset={primaryBootstrapFile}><Download size={16}/>{t(primaryChoice.label.en,primaryChoice.label.zh)}</a>
        </div>:detected&&<div className="download-recommend download-os-picker" data-os-picker>
          <div className="download-recommend-info">
            <span className="micro">{t('CHOOSE YOUR PLATFORM','选择你的平台')}</span>
            <span className="download-group-requirement">{t('We couldn\'t detect your system — pick your online bootstrap installer below.','未能识别你的系统——请在下方选择对应平台的在线引导安装器。')}</span>
          </div>
          <div className="download-os-actions">
            <a className="button dark" href={bootstrapInstallerUrl('Respire-Setup.exe')} data-bootstrap-link data-asset="Respire-Setup.exe"><AppWindow size={15}/>Windows</a>
            <a className="button dark" href={bootstrapInstallerUrl('Respire-Installer.dmg')} data-bootstrap-link data-asset="Respire-Installer.dmg"><Apple size={15}/>macOS</a>
            <a className="button dark" href={bootstrapInstallerUrl('respire-installer-linux-amd64')} data-bootstrap-link data-asset="respire-installer-linux-amd64"><Terminal size={15}/>Linux (x64)</a>
            <a className="button dark" href={bootstrapInstallerUrl('respire-installer-linux-arm64')} data-bootstrap-link data-asset="respire-installer-linux-arm64"><Terminal size={15}/>Linux (ARM64)</a>
          </div>
        </div>}

        <div className="download-cli" data-cli-install>
          <div className="download-cli-head">
            <span className="micro"><Terminal size={13}/>{t('OR INSTALL VIA COMMAND LINE','或通过命令行一键安装')}</span>
            <span className="download-group-requirement">{t('Auto-selects the fastest GitHub mirror with SHA-256 verification.','自动测速镜像并校验 SHA-256。')}</span>
          </div>
          <div className="download-cli-row">
            <code className="download-cli-code" data-cli-command>{cliCommand}</code>
            <button type="button" className="text-action download-copy-btn" onClick={()=>copyCommand(cliCommand)} data-copy-cli>
              {copiedCmd===cliCommand?<><Check size={14}/>{t('Copied','已复制')}</>:<><Copy size={14}/>{t('Copy','复制')}</>}
            </button>
          </div>
        </div>
      </section>

      <section aria-label={t('Offline packages and checksums','离线完整包与校验和')} className="download-offline-wrap">
        <details className="download-offline" data-offline-downloads>
          <summary className="download-offline-summary">
            <ChevronDown size={16}/>
            <span>{t('Offline full packages, SHA256SUMS & all platforms','离线完整包、SHA256 校验和与全部平台')}</span>
            {manifest?.version&&<span className="micro">{manifest.version}</span>}
          </summary>
          <div className="download-offline-body">
            <div className="download-offline-toolbar">
              <label className="download-mirror">
                <input type="checkbox" checked={mirror} onChange={e=>setMirror(e.target.checked)} data-mirror-toggle/>
                <span>{t(`Mainland China mirror (${mirrorHost})`,`中国大陆镜像（${mirrorHost}）`)}</span>
              </label>
              <div className="download-offline-meta-links">
                <a href={shaSumsUrl} data-sha256sums-link><ShieldCheck size={15}/>{t('SHA256SUMS','SHA256SUMS')}</a>
                <a href={releaseNotesUrl} target="_blank" rel="noopener noreferrer" data-release-link><Download size={15}/>{manifest?.tag?t(`Release ${manifest.tag}`,`${manifest.tag} 发布说明`):t('Release notes','发布说明')}</a>
                <a href={CLIENT_RELEASES_URL} target="_blank" rel="noopener noreferrer"><Download size={15}/>{t('All releases','全部版本')}</a>
              </div>
            </div>
            {targetEntries.length>0?<div className="download-grid" data-download-grid>
              {targetEntries.map(([targetKey,entry])=>{
                const file=fileNameFromUrl(entry.url);
                return <a key={targetKey} className="download-card" href={resolveUrl(entry.url)} data-download-link data-target={targetKey} data-asset={file}>
                  <span className="card-tags"><span className="micro">{targetKey}</span><span className="kind-chip">{entry.kind}</span></span>
                  <strong>{file}</strong>
                  <span className="download-size">{formatSize(entry.size)}</span>
                  <span className="download-sha" title={entry.sha256}>sha256:{entry.sha256.slice(0,12)}…</span>
                </a>;
              })}
            </div>:manifestStatus==='error'?<p className="download-group-requirement" data-manifest-error>{t('Could not load /releases/latest.json. Browse all builds on GitHub Releases.','无法加载 /releases/latest.json，请前往 GitHub Releases 查看全部构建。')}</p>:<p className="download-group-requirement">{t('Loading release manifest… You can also browse all builds on GitHub Releases.','正在加载版本清单……你也可以直接前往 GitHub Releases 查看全部构建。')}</p>}
          </div>
        </details>
      </section>

      <section className="download-notes">
        <div>
          <h2>{t('After the download','下载之后')}</h2>
          <p className="download-notes-lede">{t('The bootstrap installer downloads the verified release payload for your architecture and keeps everything stored under ~/.rsrs on your device.','在线引导安装器会自动拉取与你设备架构匹配的已校验安装包，所有本地数据均保存在设备的 ~/.rsrs 下。')}</p>
          <div className="download-steps" data-install-notes>
            {OS_META.map(meta=>{const Icon=OS_ICONS[meta.os];return <article key={meta.os} data-install-platform={meta.os} data-recommended-group={os===meta.os?'':undefined}>
              <h3><Icon size={18}/>{t(meta.name.en,meta.name.zh)}</h3>
              <ol>{meta.steps[lang].map(step=><li key={step}>{step}</li>)}</ol>
              <span className="download-group-requirement">{t(meta.requires.en,meta.requires.zh)}</span>
            </article>;})}
          </div>
        </div>
        <aside className="download-aside">
          <h2>{t('Verify and browse','校验与更多资源')}</h2>
          <div className="download-links">
            <a href={shaSumsUrl} data-aside-sha256sums><ShieldCheck size={15}/>{t('SHA256 checksums (SHA256SUMS)','SHA256 校验和（SHA256SUMS）')}</a>
            <a href={releaseNotesUrl} target="_blank" rel="noopener noreferrer"><Download size={15}/>{t('Release notes','发布说明')}</a>
            <a href={CLIENT_RELEASES_URL} target="_blank" rel="noopener noreferrer"><Download size={15}/>{t('All releases and Dev pre-releases','全部版本与 Dev 预发布')}</a>
            <a href={docsUrl(lang,'/')} target="_blank" rel="noopener noreferrer"><Terminal size={15}/>{t('Documentation','文档')}</a>
          </div>
          <p className="download-legal">{t('Installers verify SHA-256 digests against rsrs.rs/releases/latest.json before writing binaries; all builds are produced by CI from the public repository.','安装器在写入二进制前会对照 rsrs.rs/releases/latest.json 校验 SHA-256 摘要；所有安装包均由 CI 从公开仓库构建。')}</p>
        </aside>
      </section>
    </main>
    <footer className="site-footer download-footer"><Mark small/><span>{t('Local first. Yours to keep.','本地优先，始终属于你。')}</span><div><a href={CLIENT_REPO_URL} target="_blank" rel="noopener noreferrer">GitHub · risense-ai/respire</a><a href={docsUrl(lang,'/')} target="_blank" rel="noopener noreferrer">{t('Documentation','文档')}</a><span>© 2026 Respire</span></div></footer>
  </div>;
}
