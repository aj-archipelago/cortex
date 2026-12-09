const arabic = {
    title: 'رفيق كونسيرج',
    openToConnect: 'فتح كونسيرج للتوصيل',
    intro: 'أدواتك، أينما كانت.',
    oneStep: 'خطوة أخيرة',
    approveTitle: 'توصيل هذا الكمبيوتر؟',
    approveHelp: 'اسمح لحساب Concierge هذا باستخدام الأدوات التي تفعّلها هنا.',
    approve: 'الموافقة على الاتصال',
    approveDesktop: 'توصيل وإعداد التحكّم بسطح المكتب',
    desktopScope: 'يسمح التحكّم بسطح المكتب للحساب أعلاه برؤية شاشاتك واستخدام الماوس ولوحة المفاتيح. يمكنك إيقافه من رفيق كونسيرج.',
    cancel: 'إلغاء',
    welcome: 'ابدأ من Concierge.',
    welcomeHelp:
        'افتح الموصلات في Concierge واختر «توصيل هذا الكمبيوتر». سيتم إدخال حسابك تلقائياً.',
    installed: 'تم التثبيت',
    connectStep: 'اتصال',
    approveStep: 'موافقة',
    ready: 'جاهز لمساعدتك.',
    readyHelp: 'يمكنك إغلاق هذه النافذة. سيبقى رفيق Concierge جاهزاً في الخلفية.',
    open: 'فتح Concierge ↗',
    tools: 'موصلاتك',
    files: 'اختر مجلداً',
    filesHelp: 'شارك المجلدات للقراءة فقط أو للتعديل، دون إعدادات.',
    testScreenshot: 'اختبار لقطة الشاشة محلياً',
    computerTitle: 'التحكّم بسطح المكتب',
    restartCompanion: 'إغلاق رفيق كونسيرج وإعادة فتحه',
    keychainHelp: 'إذا طلبت سلسلة المفاتيح السماح لرفيق كونسيرج بالوصول، فاختر «السماح دائماً» لحفظ هذا الاتصال.',
    shellTitle: 'أوامر الطرفية',
    shellHelp: 'اسمح لكونسيرج بتشغيل أوامر على هذا الكمبيوتر (LocalSSH).',
    shellEnable: 'تفعيل',
    shellModeLabel: 'وضع الأذونات',
    modeAlwaysAsk: 'السؤال دائماً (مع التذكّر للجلسة)',
    modeAutoApprove: 'موافقة تلقائية للأوامر الآمنة (فحص ذكي)',
    modeAlwaysAllow: 'السماح دائماً (تشغيل دون سؤال)',
    clearSession: 'مسح الأوامر المتذكَّرة',
    advanced: 'إعدادات متقدمة',
    custom: 'موصل مخصص',
    customHelp: 'اتصل بخادم MCP محلي أو على شبكة خاصة أو في السحابة.',
    name: 'الاسم',
    address: 'عنوان الخادم',
    transport: 'نوع الاتصال',
    token: 'رمز الوصول (إذا لزم)',
    add: 'إضافة موصل',
    import: 'استيراد الإعدادات…',
    manual: 'الاتصال باستخدام رمز',
    site: 'عنوان Concierge',
    pair: 'الحصول على رمز الاقتران',
    codeHelp: 'أدخل هذا الرمز في Concierge:',
    expiry: 'تنتهي الصلاحية خلال 10 دقائق.',
    restart: 'إعادة التشغيل للتحديث',
    footer: 'أدر الوصول من Concierge. أوقف الاتصال مؤقتاً من شريط القوائم أو علبة النظام في أي وقت.',
};
const statuses = {
    connected: ['Connected · running quietly', 'متصل · يعمل في الخلفية'],
    connecting: ['Connecting…', 'جارٍ الاتصال…'],
    offline: ['Reconnecting automatically…', 'جارٍ إعادة الاتصال تلقائياً…'],
    paused: ['Paused', 'متوقف مؤقتاً'],
    unpaired: ['Ready to connect', 'جاهز للاتصال'],
    pairing: ['Waiting for approval in Concierge', 'بانتظار الموافقة في Concierge'],
    locked: ['Unlock your keychain to connect', 'افتح سلسلة المفاتيح للاتصال'],
};
const updateLabels = {
    unavailable: [
        'Local build · updates unavailable',
        'نسخة تجريبية داخلية · التحديثات غير متاحة',
    ],
    current: [
        'Up to date · updates download automatically',
        'محدّث · تنزيل التحديثات تلقائياً',
    ],
    downloading: ['Downloading an update…', 'جارٍ تنزيل تحديث…'],
    ready: ['Update ready', 'التحديث جاهز'],
    error: [
        'Update check failed · will retry',
        'تعذر البحث عن تحديث · ستتم إعادة المحاولة',
    ],
};
const shellModeHelp = {
    always_ask: [
        'Asks before each command. You can choose “Allow for this session”.',
        'يسألك قبل كل أمر، مع خيار «تذكّر لهذه الجلسة».',
    ],
    auto_approve: [
        'A fast safety model approves clearly safe commands, asks you for risky ones, and blocks dangerous commands.',
        'يوافق نموذج أمان سريع على الأوامر الآمنة، ويسألك عند الأوامر الحساسة، ويمنع الخطرة.',
    ],
    always_allow: [
        'Runs commands immediately without prompting. Only use if you fully trust every assistant using this computer.',
        'يشغّل الأوامر فوراً دون سؤال. استخدمه فقط إذا كنت تثق تماماً بكل مساعد يستخدم هذا الكمبيوتر.',
    ],
};
const $ = (id) => document.getElementById(id);
let isArabic = false;
function render(state) {
    isArabic = String(state.locale).startsWith('ar');
    document.documentElement.lang = isArabic ? 'ar' : 'en';
    document.documentElement.dir = isArabic ? 'rtl' : 'ltr';
    if (isArabic)
        document.querySelectorAll('[data-t]').forEach((el) => {
            if (arabic[el.dataset.t]) el.textContent = arabic[el.dataset.t];
        });
    $('status').textContent =
        statuses[state.status]?.[isArabic ? 1 : 0] || state.status;
    $('dot').classList.toggle('online', state.status === 'connected');
    const paired =
        Boolean(state.conciergeUrl) &&
        !['unpaired', 'locked', 'pairing'].includes(state.status);
    const wizard = paired && !state.handoff && (state.desktopStage === 'setup' ||
        (state.desktopStage === 'allowed' && state.permissionStep !== 'ready'));
    if (wizard) {
        $('status').textContent = isArabic ? 'إعداد التحكّم بسطح المكتب' : 'Setting up desktop control';
        $('dot').classList.remove('online');
    }
    $('intro').hidden = wizard;
    $('welcome').hidden = paired || Boolean(state.handoff);
    $('welcome-open').hidden = state.status === 'pairing' || state.status === 'locked';
    $('connected').hidden = !paired || Boolean(state.handoff) || wizard;
    $('desktop-card').hidden = !paired || Boolean(state.handoff);
    $('tools-panel').hidden = !paired || Boolean(state.handoff) || wizard;
    $('advanced').hidden = wizard || Boolean(state.handoff);
    $('footer').hidden = wizard;
    $('keychain-help').hidden = !state.isMac;
    $('approval').hidden = !state.handoff;
    if (state.handoff) {
        const offerDesktop = state.handoff.kind === 'connect';
        $('approve-desktop').hidden = !offerDesktop;
        $('approve').textContent = offerDesktop
            ? (isArabic ? 'توصيل فقط' : 'Connect only')
            : (isArabic ? arabic.approve : 'Approve connection');
        $('pair-desktop-scope').hidden = !offerDesktop;
        $('approval-account').textContent = state.handoff.account;
        $('approval-site').textContent = state.handoff.site;
        $('approval-tool').textContent =
            state.handoff.kind === 'files'
                ? isArabic
                    ? 'ستختار المجلدات التي يمكن لتطبيق Concierge قراءتها وتعديلها.'
                    : 'You will choose the folders Concierge can read and edit.'
                : state.handoff.server
                  ? `${state.handoff.server.name} · ${state.handoff.server.url}`
                  : '';
    }
    $('account').textContent = state.account || '';
    $('connected-site').textContent = state.conciergeUrl || '';
    $('pause').textContent =
        state.status === 'paused'
            ? isArabic
                ? 'استئناف'
                : 'Resume'
            : isArabic
              ? 'إيقاف مؤقت'
              : 'Pause';
    if (!$('site').value) $('site').value = state.conciergeUrl || '';
    $('pairing').hidden = !state.code;
    $('code').textContent = state.code?.match(/.{1,4}/g)?.join('-') || '';
    const visibleServers = (state.servers || []).filter(
        (s) => s.type !== 'shell' && s.type !== 'computer',
    );
    $('count').textContent = state.servers?.length || 0;
    $('servers').replaceChildren();
    for (const server of visibleServers) {
        const li = document.createElement('li');
        const text = document.createElement('span');
        text.textContent = server.name;
        const detail = document.createElement('small');
        if (server.type === 'files') {
            detail.textContent =
                server.folders?.join(', ') ||
                (isArabic ? 'ملفات ومجلدات' : 'Files and folders');
            detail.dir = 'ltr';
        } else {
            detail.textContent =
                server.url ||
                (isArabic
                    ? 'أداة على هذا الكمبيوتر'
                    : 'Tool on this computer');
        }
        text.append(detail);
        const controls = document.createElement('div');
        controls.className = 'row-controls';
        if (server.type === 'files') {
            const access = document.createElement('select');
            access.className = 'access-select';
            access.setAttribute(
                'aria-label',
                isArabic ? 'صلاحية المجلد' : 'Folder access',
            );
            const ro = document.createElement('option');
            ro.value = 'ro';
            ro.textContent = isArabic ? 'للقراءة فقط' : 'Read only';
            const rw = document.createElement('option');
            rw.value = 'rw';
            rw.textContent = isArabic ? 'قابل للتعديل' : 'Can edit';
            access.append(ro, rw);
            access.value = server.access === 'ro' ? 'ro' : 'rw';
            access.addEventListener('change', () =>
                action(() => window.companion.setAccess(server.id, access.value)),
            );
            controls.append(access);
        }
        const remove = document.createElement('button');
        remove.className = 'text-button';
        remove.textContent = isArabic ? 'إزالة' : 'Remove';
        remove.addEventListener('click', () =>
            action(() => window.companion.remove(server.id)),
        );
        controls.append(remove);
        li.append(text, controls);
        $('servers').append(li);
    }
    renderDesktop(state);
    const shell = state.shell || {
        enabled: false,
        permissionMode: 'always_ask',
        sessionApprovalCount: 0,
    };
    $('shell-enabled').checked = Boolean(shell.enabled);
    $('shell-options').hidden = !shell.enabled;
    $('shell-mode').value = shell.permissionMode || 'always_ask';
    $('shell-mode-help').textContent =
        shellModeHelp[shell.permissionMode]?.[isArabic ? 1 : 0] ||
        shellModeHelp.always_ask[isArabic ? 1 : 0];
    const sessionCount = shell.sessionApprovalCount || 0;
    $('shell-session-row').hidden = !shell.enabled || sessionCount === 0;
    $('shell-session-count').textContent = isArabic
        ? `تم تذكّر ${sessionCount} أمر لهذه الجلسة`
        : `${sessionCount} command${sessionCount === 1 ? '' : 's'} remembered this session`;
    $('update-status').textContent =
        updateLabels[state.updateStatus]?.[isArabic ? 1 : 0] || '';
    $('update').hidden = state.updateStatus !== 'ready';
    if (state.setupError) {
        $('error').textContent = errorText(state.setupError);
        $('error').hidden = false;
    }
}
const arabicErrors = {
    'Invalid setup link': 'رابط الإعداد غير صالح',
    'Invalid setup response': 'استجابة الإعداد غير صالحة',
    'Setup link expired. Return to Concierge and select Connect this computer again.':
        'انتهت صلاحية الرابط. عُد إلى Concierge واختر توصيل هذا الكمبيوتر مجدداً.',
    'Could not connect. Return to Concierge and try again.':
        'تعذر الاتصال. عُد إلى Concierge وحاول مجدداً.',
    'Your Concierge administrator has not enabled companion connections':
        'لم يفعّل المسؤول اتصالات رفيق Concierge بعد.',
    'Enable your operating system keychain before connecting':
        'فعّل سلسلة مفاتيح نظام التشغيل قبل الاتصال.',
    'Open the connection from Concierge again': 'افتح الاتصال من Concierge مجدداً.',
    'Please wait for the current change': 'يرجى انتظار اكتمال التغيير الحالي.',
    'Please wait for the current change, then open the connection again':
        'انتظر اكتمال التغيير الحالي، ثم افتح الاتصال مجدداً.',
    'Approve or cancel the current connection first':
        'وافق على الاتصال الحالي أو ألغِه أولاً.',
    'Connect this computer from Concierge first':
        'وصّل هذا الكمبيوتر من Concierge أولاً.',
    'Remove a connector before adding another':
        'أزل موصلاً قبل إضافة موصل آخر.',
    'Wait for the current tool to finish, then try again':
        'انتظر انتهاء الأداة الحالية ثم حاول مجدداً.',
};
const errorText = (text) => (isArabic ? arabicErrors[text] || text : text);
async function action(fn) {
    $('error').hidden = true;
    document.querySelectorAll('button').forEach((b) => {
        b.disabled = true;
    });
    try {
        const result = await fn();
        if (result.error) throw new Error(result.error);
        if (result.value) render(result.value);
        return true;
    } catch (e) {
        $('error').textContent = errorText(e.message);
        $('error').hidden = false;
        return false;
    } finally {
        document.querySelectorAll('button').forEach((b) => {
            b.disabled = false;
        });
    }
}
$('welcome-open').addEventListener('click', () => action(() => window.companion.open()));
$('approve-desktop').addEventListener('click', () => action(() => window.companion.approve(true)));
for (const name of [
    'approve',
    'cancel',
    'files',
    'open',
    'pause',
    'update',
    'import',
])
    $(name).addEventListener('click', () =>
        action(() => window.companion[name]()),
    );
$('pair-form').addEventListener('submit', (event) => {
    event.preventDefault();
    action(() => window.companion.pair($('site').value));
});
$('server-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const ok = await action(() =>
        window.companion.add({
            id: crypto.randomUUID(),
            name: $('name').value,
            url: $('url').value,
            type: $('transport').value,
            headers: $('token').value
                ? { Authorization: `Bearer ${$('token').value}` }
                : {},
        }),
    );
    if (ok) event.target.reset();
});
$('test-screenshot').addEventListener('click', async () => {
    const button = $('test-screenshot');
    const result = $('capture-result');
    button.disabled = true;
    result.textContent = isArabic ? 'جارٍ التقاط الشاشة…' : 'Capturing…';
    try {
        const { value, error } = await window.companion.testScreenshot();
        if (error) throw new Error(error);
        const size = `${value.width} × ${value.height}`;
        result.textContent = isArabic ? `تم التقاط الشاشة محلياً بحجم ${size}.` : `Captured locally at ${size}.`;
        if (value.accessibility !== null) {
            result.textContent += value.accessibility
                ? (isArabic ? ` إذن ${value.inputPermissionName} مفعّل.` : ` ${value.inputPermissionName} is enabled.`)
                : (isArabic ? ` فعّل ${value.inputPermissionName} للتحكم بالماوس ولوحة المفاتيح.` : ` Enable ${value.inputPermissionName} for mouse and keyboard input.`);
        }
    } catch (error) {
        result.textContent = errorText(error.message);
    } finally {
        button.disabled = false;
    }
});
let setupStage = 'off';
let setupStep;
let renewPermission = false;
let refreshTimer;
let refreshing = false;
function renderDesktop(state) {
    const tr = (en, ar) => isArabic ? ar : en;
    setupStage = state.desktopStage;
    setupStep = state.permissionStep;
    const pending = setupStage === 'setup';
    const active = setupStage === 'allowed';
    const wizard = pending || (active && setupStep !== 'ready');
    const screen = setupStep === 'screen';
    const verifying = setupStep === 'ready';
    const permission = screen ? tr('Screen & System Audio Recording', 'تسجيل الشاشة وصوت النظام') : state.inputPermissionName;
    const identity = state.account || state.conciergeUrl;
    $('desktop-step').hidden = !wizard || !state.isMac;
    $('desktop-progress').hidden = !wizard;
    $('desktop-off').hidden = !active && !pending;
    $('desktop-off').textContent = pending ? tr('Cancel setup', 'إلغاء الإعداد') : tr('Turn off desktop control', 'إيقاف التحكّم بسطح المكتب');
    $('test-screenshot').hidden = !active || wizard;
    $('capture-result').hidden = !active || wizard;
    renewPermission = state.recoveryAction === 'renew';
    const recovery = Boolean(state.recoveryAction);
    $('desktop-recovery').hidden = !recovery;
    if (wizard) {
        $('desktop-step').textContent = verifying ? tr('Final check', 'التحقق الأخير') :
            screen ? tr('Permission 1 of 2', 'الإذن ١ من ٢') : tr('Permission 2 of 2', 'الإذن ٢ من ٢');
        $('computer-title').textContent = verifying
            ? (state.captureError ? tr('The screenshot check failed', 'تعذّر التحقق من لقطة الشاشة') : tr('Checking your desktop', 'جارٍ التحقق من سطح المكتب'))
            : screen ? tr('Allow screen recording', 'السماح بتسجيل الشاشة') : tr('Allow mouse and keyboard control', 'السماح بالتحكّم بالماوس ولوحة المفاتيح');
        $('desktop-explanation').textContent = verifying
            ? tr('Companion takes a local screenshot and discards it to check access.', 'يلتقط رفيق كونسيرج صورة محلية ثم يحذفها للتحقق من الإذن.')
            : tr(`In ${permission}, turn on the switch next to Concierge Companion. If macOS offers Quit & Reopen, choose it.`,
                 `في «${permission}»، فعّل المفتاح بجانب رفيق كونسيرج. إذا عرض Mac الإنهاء وإعادة الفتح، فاختر ذلك.`);
        $('desktop-progress').textContent = verifying
            ? state.captureError || tr('Checking…', 'جارٍ التحقق…')
            : tr('Companion checks for the change while System Settings is open. You can return to setup from the Dock.',
                 'يتحقق رفيق كونسيرج من الإذن أثناء فتح إعدادات النظام. يمكنك العودة إلى الإعداد من شريط التطبيقات.');
        $('desktop-primary').textContent = verifying ? tr('Check again', 'التحقق مجدداً') :
            tr(`Open ${permission}`, `فتح ${permission}`);
        if (recovery) {
            $('recovery-help').textContent = renewPermission
                ? tr('Access still does not work after restarting. Renew this permission for Concierge Companion. macOS will ask you to allow it again.',
                     'لم يعمل الإذن بعد إعادة التشغيل. جدّد هذا الإذن لرفيق كونسيرج وسيطلب منك Mac السماح مجدداً.')
                : tr('Already switched on? Restart Companion to pick up the change. Setup will reopen here.',
                     'المفتاح مفعّل بالفعل؟ أعد تشغيل رفيق كونسيرج لتطبيق التغيير. سيُستأنف الإعداد هنا.');
            $('desktop-relaunch').textContent = renewPermission ? tr('Renew permission and reopen', 'تجديد الإذن وإعادة الفتح') : tr('Restart and check again', 'إعادة التشغيل والتحقق');
        }
    } else {
        $('computer-title').textContent = active ? tr('Desktop control is ready', 'التحكّم بسطح المكتب جاهز') : tr('Desktop control', 'التحكّم بسطح المكتب');
        $('desktop-explanation').textContent = active
            ? tr(`Select Done to let ${identity} use this desktop in Concierge. You can turn access off here or from the menu bar.`,
                 `اختر «تم» للسماح لـ ${identity} باستخدام سطح المكتب في كونسيرج. يمكنك إيقاف الوصول هنا أو من شريط القوائم.`)
            : tr(`Allow ${identity || 'your account'} on ${state.conciergeUrl} to see your displays and use your mouse and keyboard until you turn access off.`,
                 `اسمح لحساب ${identity || ''} على ${state.conciergeUrl} برؤية الشاشات واستخدام الماوس ولوحة المفاتيح حتى توقف الإذن.`);
        $('desktop-primary').textContent = active ? tr('Done', 'تم') : tr('Set up desktop control', 'إعداد التحكّم بسطح المكتب');
    }
    if (!pending && refreshTimer) { clearInterval(refreshTimer); refreshTimer = undefined; }
    if (pending && !refreshTimer) refreshTimer = setInterval(refreshSetup, 1500);
}
async function refreshSetup() {
    if (refreshing || setupStage !== 'setup') return;
    refreshing = true;
    try {
        const {value, error} = await window.companion.desktopSetup('refresh');
        if (value) render(value);
        if (error) { $('error').textContent = errorText(error); $('error').hidden = false; }
    } finally { refreshing = false; }
}
window.addEventListener('focus', refreshSetup);
$('desktop-primary').addEventListener('click', () => action(() => window.companion.desktopSetup(
    setupStage === 'setup' ? 'retry' : setupStage === 'allowed' && setupStep === 'ready' ? 'done' : 'enable'
)));
$('desktop-off').addEventListener('click', () => action(() => window.companion.desktopSetup('off')));
$('desktop-relaunch').addEventListener('click', () => action(() => window.companion.desktopSetup(renewPermission ? 'renew' : 'relaunch', setupStep)));
$('shell-enabled').addEventListener('change', () => {
    action(() =>
        window.companion.setShell({
            enabled: $('shell-enabled').checked,
            permissionMode: $('shell-mode').value,
        }),
    );
});
$('shell-mode').addEventListener('change', () => {
    action(() =>
        window.companion.setShell({
            enabled: $('shell-enabled').checked,
            permissionMode: $('shell-mode').value,
        }),
    );
});
$('clear-session').addEventListener('click', () => {
    action(() => window.companion.clearSessionApprovals());
});
window.companion.onState(render);
action(() => window.companion.state());
