// 기술사 6개월 아이폰 앱: web/ 웹앱을 앱 안에 넣어 WebView 화면 전체로 띄운다.
// 화면과 계산은 모두 web/app.js가 하고, 이 파일은 저장·복사·파일·확인 창·화면 켜 두기·받아 오기·알림만 잇는다(native/host.js).
// 관리자가 승인한 휴대폰만 연다(native/member.js, Firebase). 승인 전에는 회원 화면(native/Gate.js)만 보인다.
// 화면·계산 코드(web 묶음 포함)는 EAS Update로 App Store 없이 받는다(native/updates.js, 3.2.0). 네이티브가 바뀐 빌드만 App Store로.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState, Linking, Platform, StyleSheet, Text, View, useColorScheme } from 'react-native';
import Constants from 'expo-constants';
import * as Clipboard from 'expo-clipboard';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import * as SecureStore from 'expo-secure-store';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import * as Updates from 'expo-updates';
import { WebView } from 'react-native-webview';
import { bootScript, createHost, jsLiteral } from './native/host';
import { pickFile, pickImage, prepareWeb, readNotifConfig, readStore, saveFile, writeStore } from './native/files';
import * as notify from './native/notify';
import { createMember } from './native/member';
import Gate from './native/Gate';
import { CHECK_EVERY, STORE_EVERY, STORE_LOOKUP, parseStore, updState, verOf } from './native/updates';

SplashScreen.preventAutoHideAsync().catch(() => {});

const BG = { light: '#EEF1F4', dark: '#0E1319' }; // styles.css의 --paper
const AWAKE_TAG = 'pe-timer';

function savedTheme(store) {
  try { return (JSON.parse(store.pe_state_v1 || '{}').settings || {}).theme; } catch (e) { return null; }
}

// 확인 창: "이 카드를 숨길까요? 가져오기 화면에서 …"처럼 첫 문장은 제목, 나머지는 본문
let lastAlertClosed = 0;
function confirmAlert(msg) {
  const m = msg.match(/^(.+?[?.])\s+([\s\S]+)$/);
  const danger = /지웁|삭제|덮어/.test(msg);
  return new Promise(resolve => {
    const done = ok => () => { lastAlertClosed = Date.now(); resolve(ok); };
    const show = () => Alert.alert(m ? m[1] : msg, m ? m[2] : undefined, [
      { text: '취소', style: 'cancel', onPress: done(false) },
      { text: '확인', style: danger ? 'destructive' : 'default', onPress: done(true) },
    ]);
    // 확인 창 두 개가 이어질 때(전체 초기화) 앞 창이 닫히는 동안 기다린다
    setTimeout(show, Math.max(0, 400 - (Date.now() - lastAlertClosed)));
  });
}

const isLocal = url => /^file:\/\//.test(url || '');

// 회원: Firebase 설정은 EAS 환경 변수(EXPO_PUBLIC_FIREBASE_*)로 빌드에 들어간다. 계정 열쇠는 이 기기 키체인에만 둔다.
const KC = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
// 빌드에 든 Firebase 설정을 키체인에도 적어 둔다. 앱 안 업데이트로 받은 코드에 값이 빠졌으면(eas update를 --environment 없이 올린 경우) 적어 둔 값으로 연다
const FB_KEY = 'pe_fbcfg';
function fbConfig() {
  const env = { apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY || '', projectId: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID || '' };
  try {
    if (env.apiKey && env.projectId) {
      const t = JSON.stringify(env);
      if (SecureStore.getItem(FB_KEY, KC) !== t) SecureStore.setItem(FB_KEY, t, KC);
      return env;
    }
    const kept = JSON.parse(SecureStore.getItem(FB_KEY, KC) || 'null');
    if (kept && kept.apiKey && kept.projectId) return kept;
  } catch (e) { /* 키체인을 못 읽으면 빌드 값 그대로 */ }
  return env;
}
const FB = fbConfig();
const member = createMember({
  apiKey: FB.apiKey,
  projectId: FB.projectId,
  // API 키를 iOS 앱으로 제한해 두면(Google Cloud 콘솔) 이 머리글이 있는 요청만 받는다
  fetch: (url, opt) => fetch(url, { ...opt, headers: { ...(opt && opt.headers), 'X-Ios-Bundle-Identifier': (Constants.expoConfig && Constants.expoConfig.ios && Constants.expoConfig.ios.bundleIdentifier) || '' } }),
  store: { get: k => SecureStore.getItemAsync(k, KC), set: (k, v) => SecureStore.setItemAsync(k, v, KC), del: k => SecureStore.deleteItemAsync(k, KC) },
});
// 관리자에게 보낸 문자의 "어디서": 보낸 화면(join·wait·app)과 이 기기 정보(이름·위치는 넣지 않는다)
const DEV = `iOS ${Platform.Version} · 앱 ${(Constants.expoConfig && Constants.expoConfig.version) || ''}`;
const sendErr = e => (e && e.code === 'offline' ? '인터넷에 연결되어 있지 않아요' : e && e.code === 'denied' ? '관리자가 아직 문자 받기를 켜지 않았어요. 관리자에게 앱 밖으로 알려 주세요' : String((e && e.message) || e));
async function sendMsg(text, from) {
  try { return await member.sendMsg(text, from, DEV); } catch (e) { throw new Error(sendErr(e)); }
}
const memberState = e => (e && e.code === 'offline' ? { state: 'offline' } : e && e.code === 'nocfg' ? { state: 'nocfg' } : { state: 'error', msg: String((e && e.message) || e) });

// 앱 업데이트: 개발 실행·업데이트 설정이 없는 빌드에서는 쓰지 않는다. RUNNING은 지금 도는 버전(앱 안 업데이트로 받은 것이면 그 버전)
const UPD_ON = !!Updates.isEnabled && !__DEV__;
const RUNNING = (Constants.expoConfig && Constants.expoConfig.version) || '';
const BUNDLE_ID = (Constants.expoConfig && Constants.expoConfig.ios && Constants.expoConfig.ios.bundleIdentifier) || '';
const pause = ms => new Promise(r => setTimeout(r, ms));

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } });
  return { ok: r.ok, status: r.status, text: r.ok ? await r.text() : '' };
}

export default function App() {
  const system = useColorScheme();
  const web = useRef(null);
  const store = useRef(null); // 가장 최근 학습 기록(웹뷰를 다시 띄울 때 이것을 넣는다)
  const notifCfg = useRef(null);
  const loaded = useRef(false);
  const pendingHash = useRef(null);
  const [files, setFiles] = useState(null);
  const [error, setError] = useState(null);
  const [dark, setDark] = useState(null);
  const [gen, setGen] = useState(0);
  const [m, setM] = useState({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  const [gateErr, setGateErr] = useState(null);
  const [thread, setThread] = useState(null);   // 승인 전 화면의 관리자와 주고받은 말(보낸 문자·관리자 답장)
  const freshIds = useRef(new Set());
  const lastCheck = useRef(0);

  const inject = useCallback(code => { if (web.current) web.current.injectJavaScript(code); }, []);
  const go = useCallback(h => inject(`window.PE_IO&&PE_IO._go(${jsLiteral(h)});true;`), [inject]);

  // 앱 업데이트(3.2.0): 켤 때는 expo-updates가 알아서 확인하고 받아 둔다(ON_LOAD, 다음에 켤 때 적용). 다시 볼 때 30분마다 확인해 받아 두고,
  // 상태를 웹 화면에 알린다(오늘 화면 "새 버전을 받아 두었어요 · 최신 버전 받기", 더보기 "앱 업데이트"). App Store에만 있는 새 버전은 12시간마다 조회
  const U = Updates.useUpdates();
  const [storeVer, setStoreVer] = useState(null);
  const lastUpd = useRef(Date.now());
  const lastStore = useRef(0);
  const bgRef = useRef(BG.light);
  const upd = useMemo(() => updState(U, { enabled: UPD_ON, store: storeVer, running: RUNNING }), [U, storeVer]);
  const updRef = useRef(upd);
  updRef.current = upd;
  const pushUpd = useCallback(() => inject(`window.PE_IO&&PE_IO._update&&PE_IO._update(${jsLiteral(updRef.current)});true;`), [inject]);
  useEffect(() => { if (loaded.current) pushUpd(); }, [upd.s, upd.v, upd.at, upd.err, pushUpd]);
  // 새 버전 확인 → 있으면 받아 둔다(받는 중·받아 둠은 useUpdates로 알린다)
  const checkUpd = useCallback(async () => {
    lastUpd.current = Date.now();
    const r = await Updates.checkForUpdateAsync();
    const found = !!(r.isAvailable || r.isRollBackToEmbedded);   // 되돌리기(올린 사람이 앱에 든 버전으로 되돌림)도 받아 둔다
    if (found) Updates.fetchUpdateAsync().catch(() => {});
    return { found, v: verOf(r) };
  }, []);
  const checkStore = useCallback(async () => {
    if (!UPD_ON || !BUNDLE_ID || Date.now() - lastStore.current < STORE_EVERY) return;
    lastStore.current = Date.now();
    try { const r = await fetchText(STORE_LOOKUP + encodeURIComponent(BUNDLE_ID)); if (r.ok) setStoreVer(parseStore(r.text)); } catch (e) { /* 다음 조회 때 */ }
  }, []);
  // "최신 버전 받기": 받는 중이면 다 받을 때까지(최대 2분), 받아 둔 것이 없으면 확인·받기 → 앱을 다시 연다(웹 화면이 기록을 먼저 저장해 둔다)
  const applyUpd = useCallback(async () => {
    for (let i = 0; i < 400 && updRef.current.s === 'busy'; i++) await pause(300);
    if (updRef.current.s !== 'ready') {
      lastUpd.current = Date.now();
      const r = await Updates.checkForUpdateAsync();
      if (!r.isAvailable && !r.isRollBackToEmbedded) return { s: 'none' };
      const f = await Updates.fetchUpdateAsync();
      if (!f.isNew && !f.isRollBackToEmbedded) return { s: 'none' };
    }
    setTimeout(() => { Updates.reloadAsync({ reloadScreenOptions: { backgroundColor: bgRef.current, fade: true } }).catch(() => {}); }, 150);
    return { s: 'reload' };
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const f = await prepareWeb();
        store.current = readStore();
        notifCfg.current = readNotifConfig();
        const t = savedTheme(store.current);
        if (t === 'dark' || t === 'light') setDark(t === 'dark');
        // 알림을 눌러 앱이 켜졌으면 그 화면으로 간다
        const h = notify.hashOf(notify.getLastNotificationResponse());
        if (h) { pendingHash.current = h; notify.clearLastNotificationResponse(); }
        // 예약 알림은 기기에 남지만, 새 휴대폰으로 옮긴 경우 등을 위해 저장된 설정대로 다시 맞춘다
        if (notifCfg.current.wd.on || notifCfg.current.su.on) notify.schedule(notifCfg.current).catch(() => {});
        setFiles(f);
      } catch (e) {
        setError(String((e && e.message) || e));
        SplashScreen.hideAsync().catch(() => {});
      }
    })();
    const t = setTimeout(() => SplashScreen.hideAsync().catch(() => {}), 5000);
    return () => clearTimeout(t);
  }, []);

  // 승인 대기·거절 화면의 주고받은 말: 받아 와 보여 주고, 처음 본 답장은 "새 답장"으로 남긴 채 읽음으로
  const loadThread = useCallback(async () => {
    try {
      const t = await member.thread();
      const un = (t.replies || []).filter(r => !r.read);
      un.forEach(r => freshIds.current.add(r.rid));   // 이번에 연 동안은 "새 답장" 표시를 남긴다(15초마다 다시 받아도)
      setThread({ msgs: t.msgs || [], replies: (t.replies || []).map(r => (freshIds.current.has(r.rid) ? { ...r, fresh: true } : r)) });
      if (un.length) member.readReplies(un.map(r => r.rid)).catch(() => {});
    } catch (e) { /* 못 받아 오면 전에 받은 그대로 */ }
  }, []);

  // 회원 상태: 승인된 적 있는 휴대폰은 바로 열고(인터넷 없어도), 뒤에서 다시 확인한다
  const recheck = useCallback(async quiet => {
    lastCheck.current = Date.now();
    try { const r = await member.check(); setM(r); setGateErr(null); if (r.state === 'pending' || r.state === 'rejected') loadThread(); return r; }
    catch (e) {
      const c = await member.cached();
      if (c && c.state === 'approved') return c;            // 승인된 휴대폰은 확인이 안 돼도 그대로 연다
      if (c && c.state && c.state !== 'none' && e.code === 'offline') setM({ ...c, offline: true });
      else setM(memberState(e));
      if (!quiet) setGateErr(e.code === 'offline' ? null : String(e.message || e));
      return null;
    }
  }, [loadThread]);

  useEffect(() => {
    (async () => {
      if (!member.configured()) return setM({ state: 'nocfg' });
      const c = await member.cached();
      if (c && c.state === 'approved') setM(c);
      await recheck(true);
    })();
  }, [recheck]);

  // 승인을 기다리는 동안 15초마다 다시 확인
  useEffect(() => {
    if (m.state !== 'pending') return undefined;
    const t = setInterval(() => { if (AppState.currentState === 'active') recheck(true); }, 15000);
    return () => clearInterval(t);
  }, [m.state, recheck]);

  // 승인 전 화면에서는 스플래시를 바로 내린다
  useEffect(() => { if (m.state !== 'loading' && m.state !== 'approved') SplashScreen.hideAsync().catch(() => {}); }, [m.state]);

  // 아이디 만들기 → 관리자에게 보낼 말(따로 보낸다: 문자를 못 보내도 아이디는 만들어진다). 문자를 보냈으면 true
  const onRegister = useCallback(async (id, code, msg) => {
    setBusy(true); setGateErr(null);
    let sent = false;
    try {
      const r = await member.register(id, code);
      if (String(msg || '').trim()) {
        try { await sendMsg(msg, 'join'); sent = true; }
        catch (e) { setGateErr('아이디는 만들었지만 관리자에게 보낼 말은 못 보냈어요. ' + e.message); }
      }
      setM(r);
    } catch (e) { setGateErr(String(e.message || e)); } finally { setBusy(false); }
    return sent;
  }, []);
  const onSend = useCallback(async text => { const r = await sendMsg(text, 'wait'); loadThread(); return r; }, [loadThread]);
  const onRefresh = useCallback(async () => { setBusy(true); await recheck(false); setBusy(false); }, [recheck]);
  const onRemove = useCallback(async () => {
    if (!(await confirmAlert('아이디를 지울까요? 승인도 함께 없어지고 처음 화면으로 돌아가요.'))) return;
    setBusy(true);
    try { setM(await member.remove()); setGateErr(null); } catch (e) { setGateErr(String(e.message || e)); } finally { setBusy(false); }
  }, []);

  useEffect(() => {
    const sub = notify.addNotificationResponseReceivedListener(r => {
      const h = notify.hashOf(r);
      if (!h) return;
      notify.clearLastNotificationResponse();
      if (loaded.current) go(h); else pendingHash.current = h;
    });
    return () => sub.remove();
  }, [go]);

  // 백그라운드로 갈 때 기록을 바로 쓰고, 돌아오면 웹앱처럼 새 세트를 확인한다
  useEffect(() => {
    let prev = AppState.currentState;
    const sub = AppState.addEventListener('change', s => {
      if (s === 'inactive' || s === 'background') inject('window.PE_IO&&PE_IO._hide();true;');
      if (s === 'active' && prev === 'background') inject('window.PE_IO&&PE_IO._wake();true;');
      if (s === 'active' && member.configured() && Date.now() - lastCheck.current > 30000) recheck(true);
      if (s === 'active' && prev === 'background' && UPD_ON) {
        if (Date.now() - lastUpd.current > CHECK_EVERY && updRef.current.s !== 'busy' && updRef.current.s !== 'ready') checkUpd().catch(() => {});
        checkStore();
      }
      prev = s;
    });
    return () => sub.remove();
  }, [inject, recheck, checkUpd, checkStore]);

  const host = useMemo(() => createHost({
    inject,
    writeStore: (k, v) => { store.current[k] = v; writeStore(k, v); },
    copy: text => Clipboard.setStringAsync(text),
    saveFile,
    pickFile,
    pickImage,
    confirm: confirmAlert,
    keepAwake: on => (on ? activateKeepAwakeAsync(AWAKE_TAG) : deactivateKeepAwake(AWAKE_TAG)).catch(() => {}),
    fetchText,
    setNotif: async cfg => (notifCfg.current = await notify.setNotif(cfg)),
    look: d => setDark(d),
    member: async (op, a) => {
      // 문자함은 규칙을 새로 게시하기 전이면 못 읽는다(msgs: null, 승인 관리는 그대로)
      if (op === 'list') return { members: await member.list(), codes: await member.codes(), me: member.uid(), msgs: await member.msgs().catch(() => null), replies: await member.replies().catch(() => []) };
      if (op === 'unread') return member.unread();
      if (op === 'msg-read') return member.markRead(a.mids);
      if (op === 'msg-del') { const n = await member.delMsgs(a.mids); if (Array.isArray(a.rids) && a.rids.length) await member.delReplies(a.rids); return n; }
      if (op === 'reply') return member.reply(String(a.uid || ''), String(a.text || ''), String(a.dec || ''));   // 관리자 답장(승인·거절과 함께)
      if (op === 'thread') return member.thread();
      if (op === 'reply-read') return member.readReplies(a.rids);
      if (op === 'plan') return member.setPlan(a);   // 관리자: 시험 일정 → config/plan(예약 작업이 읽음, 3.2.1)
      // 단답 답안지 그림(3.2.7): 목록(번호·크기·올린 때) · 한 장 받기 · 관리자 넣기(바꾸기)·지우기
      if (op === 'fig-list') return member.figList();
      if (op === 'fig-get') return member.figGet(String(a.cid || ''));
      if (op === 'fig-set') return member.figSet(String(a.cid || ''), String(a.b64 || ''), String(a.type || ''), Number(a.w), Number(a.h));
      if (op === 'fig-del') return member.figDel(String(a.cid || ''));
      // 회원 현황(3.4.0): 회원 앱이 앱을 연 날·공부 요약을 보냄 · 관리자 목록
      if (op === 'stat-push') return member.statPush(a);
      if (op === 'stat-list') return member.statList();
      if (op === 'msg-send') return sendMsg(String(a.text || ''), 'app');
      if (op === 'set') return member.setStatus(String(a.uid), String(a.status));
      if (op === 'del') return member.removeMember(String(a.uid), String(a.id || ''));
      if (op === 'code-add') return member.addCode();
      if (op === 'code-del') return member.delCode(String(a.code));
      if (op === 'remove') { const r = await member.remove(); setM(r); return true; }
      throw new Error('모르는 요청: ' + op);
    },
    update: async op => {
      if (!UPD_ON) throw new Error('이 빌드는 앱 안 업데이트를 쓰지 않아요');
      if (op === 'check') return checkUpd();
      if (op === 'apply') return applyUpd();
      if (op === 'store') { const u = updRef.current; if (u.s === 'store' && u.url) await Linking.openURL(u.url); return true; }
      throw new Error('모르는 요청: ' + op);
    },
  }), [inject, checkUpd, applyUpd]);

  // 웹뷰에는 앱에 넣은 파일(file://)만 띄운다. 바깥 주소는 사파리 등 기본 앱으로 열고, 메시지도 앱 파일에서 온 것만 받는다.
  const onMessage = useCallback(e => { if (isLocal(e.nativeEvent.url)) host(e.nativeEvent.data); }, [host]);
  const onNav = useCallback(req => {
    const u = req.url || '';
    if (isLocal(u) || u === 'about:blank') return true;
    if (/^(https?|mailto|tel):/i.test(u)) Linking.openURL(u).catch(() => {});
    return false;
  }, []);

  // 화면이 뜬 뒤에 승인·관리자 상태가 바뀌어도(콘솔에서 관리자 지정 등) 앱을 다시 켜지 않고 바로 알린다
  const memberNow = useRef(null);
  memberNow.current = { id: m.id || '', admin: !!m.admin, uid: m.uid || '' };
  const pushMember = useCallback(() => inject(`window.PE_IO&&PE_IO._member&&PE_IO._member(${jsLiteral(memberNow.current)});true;`), [inject]);
  useEffect(() => { if (loaded.current && m.state === 'approved') pushMember(); }, [m.id, m.admin, m.uid, m.state, pushMember]);

  const onLoadEnd = useCallback(() => {
    loaded.current = true;
    pushMember();
    pushUpd();
    checkStore();
    SplashScreen.hideAsync().catch(() => {});
    if (pendingHash.current) { go(pendingHash.current); pendingHash.current = null; }
  }, [go, pushMember, pushUpd, checkStore]);

  // 웹뷰 프로세스가 메모리 부족으로 꺼지면, 최신 기록을 다시 넣어 새로 띄운다
  const onTerminate = useCallback(() => { loaded.current = false; setGen(g => g + 1); }, []);

  // 처음부터 #today로 연다(파일 주소에서 history.replaceState에 기대지 않도록)
  const source = useMemo(() => files && { uri: files.indexUri + '#today' }, [files]);
  const script = useMemo(() => files && bootScript({ store: store.current, notif: notifCfg.current, version: Constants.expoConfig && Constants.expoConfig.version, member: { id: m.id || '', admin: !!m.admin, uid: m.uid || '' } }), [files, gen, m.id, m.admin, m.uid]);

  const isDark = dark == null ? system === 'dark' : dark;
  const bg = isDark ? BG.dark : BG.light;
  bgRef.current = bg;   // 업데이트로 다시 열 때 잠깐 보이는 화면 색

  if (error) {
    return (
      <View style={[styles.fill, styles.center, { backgroundColor: bg }]}>
        <Text style={[styles.err, { color: isDark ? '#E9EEF4' : '#172231' }]}>앱 파일을 준비하지 못했어요.{'\n'}앱을 완전히 닫았다가 다시 열어 주세요.{'\n\n'}{error}</Text>
      </View>
    );
  }
  return (
    <View style={[styles.fill, { backgroundColor: bg }]}>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      {m.state !== 'approved' && <Gate m={m} busy={busy} error={gateErr} dark={isDark} thread={thread} onRegister={onRegister} onRefresh={onRefresh} onRemove={onRemove} onSend={onSend} />}
      {files && m.state === 'approved' && (
        <WebView
          key={gen}
          ref={web}
          source={source}
          originWhitelist={['*']}
          allowingReadAccessToURL={files.dirUri}
          injectedJavaScriptBeforeContentLoaded={script}
          onMessage={onMessage}
          onShouldStartLoadWithRequest={onNav}
          onLoadEnd={onLoadEnd}
          onContentProcessDidTerminate={onTerminate}
          setSupportMultipleWindows={false}
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustContentInsets={false}
          allowsBackForwardNavigationGestures={false}
          allowsLinkPreview={false}
          dataDetectorTypes="none"
          keyboardDisplayRequiresUserAction={false}
          webviewDebuggingEnabled={__DEV__}
          style={[styles.fill, { backgroundColor: bg }]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24 },
  err: { fontSize: 16, lineHeight: 24, textAlign: 'center' },
});
