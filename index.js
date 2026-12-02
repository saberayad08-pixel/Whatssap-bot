const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { Telegraf } = require('telegraf');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const TELEGRAM_BOT_TOKEN = '8864421941:AAHrX8rD6d6RULSE-NJ7mFl5E8ZDdyUMZj4';
const tgBot = new Telegraf(TELEGRAM_BOT_TOKEN);

let savedZarfName = "مزروف مايكي 🍷";
let savedZarfDesc = "مايكي ابادكم";
let isPublicMode = false;

const linkedSessions = new Map();
const activeSockets = new Map();
const activeSpams = new Map();
const sessionTelegramMap = new Map();
const sessionConnectedBefore = new Map();
const openAnnouncedMap = new Map();
const pairingInProgressMap = new Map();
const pairingTimeoutMap = new Map();

// فريق المالك وأعضاؤه المربوطون
let ownerTeam = null; // { ownerTgId, ownerPhone, members: Set<string> }
const tgUserStates = new Map(); // tgId -> { awaitingTeamMemberPhone?: boolean, awaitingMainLinkPhone?: boolean }

// حالات الحماية للمجموعات
const antiLinksMap = new Map();
const antiContactsMap = new Map();

// الأرقام المستهدفة لأمر التبنيد
const TARGET_NUMBERS = [
    '201128344087',
];

// القنوات التي يرسلها البوت في الكروب المستهدف قبل بدء التبنيد
const BAN_CHANNELS_MESSAGE = `https://whatsapp.com/channel/0029Vb8nmDk17Emvc6wLUy26\n\nhttps://whatsapp.com/channel/0029VbEA2KnFnSz1lTL5Lq3u`;

// الجملة الروحية المطلوبة مع حقوقك by MAIKI 🍷
const PROMO_MESSAGE = `*_Some paths we need to walk alone, perhaps the light there begins anew._*🩶\n\n*_حاول فقط 🍃_*\n\n> *by MAIKI 🍷*`;

// مسارات ملفات الفيديو المحلية داخل مجلد البوت في Katabump
const MAIKI_VIDEO_PATH = path.join(__dirname, 'maiki_ptv.mp4');
const OROCHIMARU_VIDEO_PATH = path.join(__dirname, 'orochimaru_ptv.mp4');

function getTeamMenuKeyboard() {
    return {
        inline_keyboard: [
            [{ text: "➕ اضافة عضو", callback_data: "team_add_member" }],
            [{ text: "➖ طرد عضو", callback_data: "team_kick_list" }],
            [{ text: "👥 اعضاء الفريق", callback_data: "team_members_list" }],
            [{ text: "🔙 القائمة الرئيسية", callback_data: "back_main_menu" }]
        ]
    };
}

function getMainMenuKeyboard() {
    return {
        inline_keyboard: [
            [{ text: "🔗 ربط رقم واتساب", callback_data: "link_prompt" }],
            [{ text: "👑 انشاء فريق", callback_data: "create_team_btn" }],
            [{ text: "📊 سجل المربوطين", callback_data: "list_sessions" }],
            [{ text: "👑 الملك", callback_data: "owner_info" }]
        ]
    };
}

function getPostLinkKeyboard(phoneNumber) {
    return {
        inline_keyboard: [
            [{ text: "❌ الغاء الربط", callback_data: `unlink_num_${phoneNumber}` }],
            [{ text: "🌐 .mode public", callback_data: "toggle_mode_public" }]
        ]
    };
}

function clearPairingTimer(phoneNumber) {
    const cleanNum = String(phoneNumber).replace(/[^0-9]/g, '');
    const timer = pairingTimeoutMap.get(cleanNum);
    if (timer) {
        clearTimeout(timer);
        pairingTimeoutMap.delete(cleanNum);
    }
}

async function unlinkPhoneSession(phoneNumber) {
    const cleanNum = String(phoneNumber).replace(/[^0-9]/g, '');
    clearPairingTimer(cleanNum);
    pairingInProgressMap.delete(cleanNum);

    const sock = activeSockets.get(cleanNum);
    if (sock) {
        try { await sock.logout().catch(() => {}); } catch (_) {}
        try { if (sock.ws && sock.ws.close) sock.ws.close(); } catch (_) {}
        activeSockets.delete(cleanNum);
    }
    linkedSessions.delete(cleanNum);
    sessionConnectedBefore.delete(cleanNum);
    openAnnouncedMap.delete(cleanNum);
    if (ownerTeam && ownerTeam.members) {
        ownerTeam.members.delete(cleanNum);
    }
    const sessionDir = `session_clean_${cleanNum}`;
    try {
        if (fs.existsSync(sessionDir)) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
    } catch (_) {}
}

function unwrapMessageContent(msg) {
    let curr = msg;
    for (let i = 0; i < 6 && curr; i++) {
        if (curr.viewOnceMessageV2?.message) {
            curr = curr.viewOnceMessageV2.message;
        } else if (curr.viewOnceMessageV2Extension?.message) {
            curr = curr.viewOnceMessageV2Extension.message;
        } else if (curr.viewOnceMessage?.message) {
            curr = curr.viewOnceMessage.message;
        } else if (curr.ephemeralMessage?.message) {
            curr = curr.ephemeralMessage.message;
        } else if (curr.documentWithCaptionMessage?.message) {
            curr = curr.documentWithCaptionMessage.message;
        } else if (curr.editedMessage?.message) {
            curr = curr.editedMessage.message;
        } else {
            break;
        }
    }
    return curr;
}

function extractMediaFromQuoted(quotedMsg, mediaKind) {
    if (!quotedMsg) return null;
    const candidates = [
        quotedMsg,
        unwrapMessageContent(quotedMsg),
        ...Object.values(quotedMsg).map(v => v?.message).filter(Boolean).map(m => unwrapMessageContent(m))
    ];

    for (const candidate of candidates) {
        if (!candidate) continue;
        if (mediaKind === 'image' && candidate.imageMessage) {
            return candidate.imageMessage;
        }
        if (mediaKind === 'audio' && candidate.audioMessage) {
            return candidate.audioMessage;
        }
    }
    return null;
}

async function sendLocalPtvVideo(sock, jid, localFilePath, fallbackUrl, quotedMsg = null) {
    try {
        if (fs.existsSync(localFilePath)) {
            const videoBuffer = fs.readFileSync(localFilePath);
            await sock.sendMessage(
                jid,
                {
                    video: videoBuffer,
                    mimetype: 'video/mp4',
                    ptv: true
                },
                quotedMsg ? { quoted: quotedMsg } : {}
            );
            return true;
        }
    } catch (e) {
        console.error('Local PTV error:', e.message);
    }

    try {
        await sock.sendMessage(
            jid,
            {
                video: { url: fallbackUrl },
                mimetype: 'video/mp4',
                ptv: true
            },
            quotedMsg ? { quoted: quotedMsg } : {}
        );
        return true;
    } catch (e) {
        return false;
    }
}

// طلب كود الربط مرة واحدة فقط مع انتظار دقيقتين كامليين
async function requestPairingCodeOnce(sock, phoneNumber, ctx) {
    const cleanNum = String(phoneNumber).replace(/[^0-9]/g, '');
    if (pairingInProgressMap.get(cleanNum)) return;
    pairingInProgressMap.set(cleanNum, true);

    try {
        await new Promise(resolve => setTimeout(resolve, 4000));
        if (sock.authState?.creds?.registered) return;

        const code = await sock.requestPairingCode(cleanNum);
        if (code) {
            const formattedCode = code.match(/.{1,4}/g)?.join("-") || code;
            await ctx.reply(
                `🔗 *كود الربط الخاص بك هو:*\n\n\`${formattedCode}\`\n\n📌 قم بنسخه وإدخاله فوراً في واتساب (ربط الأجهزة -> ربط برقم الهاتف). الكود صالح لمدة دقيقتين 🍷.`,
                { parse_mode: 'Markdown' }
            );

            // إعداد موقت دقيقتين (120000ms)
            clearPairingTimer(cleanNum);
            const timeoutTimer = setTimeout(async () => {
                pairingTimeoutMap.delete(cleanNum);
                pairingInProgressMap.delete(cleanNum);
                if (!sessionConnectedBefore.get(cleanNum)) {
                    await ctx.reply(
                        `⚠️ انتهت مهلة دقيقتين دون ربط الكود للرقم \`${cleanNum}\`. تعذر الربط، يرجى إعادة إرسال الرقم للربط من جديد 🍷.`,
                        { parse_mode: 'Markdown' }
                    ).catch(() => {});
                    await unlinkPhoneSession(cleanNum).catch(() => {});
                }
            }, 120000);

            pairingTimeoutMap.set(cleanNum, timeoutTimer);
        } else {
            throw new Error('Empty code');
        }
    } catch (err) {
        console.error("Pairing Error:", err?.message || err);
        pairingInProgressMap.delete(cleanNum);
        await ctx.reply("⚠️ تعذر استخراج كود الربط حالياً، تأكد أن الرقم غير محظور وحاول مجدداً 🍷.").catch(() => {});
    }
}

// --- واجهة تليجرام ---
tgBot.start((ctx) => {
    tgUserStates.delete(ctx.from.id);
    ctx.reply(
        "✨ *مرحباً بك في لوحة تحكم بوت مايكي 🍷*\nاختر إحدى الخيارات أدناه للبدء:",
        {
            parse_mode: 'Markdown',
            reply_markup: getMainMenuKeyboard()
        }
    );
});

tgBot.action("back_main_menu", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    tgUserStates.delete(ctx.from.id);
    ctx.reply(
        "✨ *مرحباً بك في لوحة تحكم بوت مايكي 🍷*\nاختر إحدى الخيارات أدناه للبدء:",
        {
            parse_mode: 'Markdown',
            reply_markup: getMainMenuKeyboard()
        }
    );
});

tgBot.action("create_team_btn", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (!ownerTeam) {
        ownerTeam = {
            ownerTgId: ctx.from.id,
            ownerPhone: null,
            members: new Set()
        };
    }
    ctx.reply(
        "تم انشاء فريقك 🍷\nاختر من القائمة:",
        { reply_markup: getTeamMenuKeyboard() }
    );
});

tgBot.action("team_add_member", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (!ownerTeam) {
        ownerTeam = { ownerTgId: ctx.from.id, ownerPhone: null, members: new Set() };
    }
    tgUserStates.set(ctx.from.id, { awaitingTeamMemberPhone: true });
    ctx.reply("📱 أرسل الآن رقم العضو مع رمز الدولة (بدون +، مثال: 2126xxxxxxxx) لتوليد كود الربط:");
});

tgBot.action("team_kick_list", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const teamMembers = ownerTeam ? Array.from(ownerTeam.members) : [];
    if (teamMembers.length === 0) {
        return ctx.reply("⚠️ لا توجد أرقام مربوطة في الفريق حالياً 🍷.", {
            reply_markup: getTeamMenuKeyboard()
        });
    }

    const buttons = teamMembers.map(num => ([
        { text: `🚫 طرد ${num}`, callback_data: `kick_team_num_${num}` }
    ]));
    buttons.push([{ text: "🔙 رجوع للفريق", callback_data: "create_team_btn" }]);

    ctx.reply("اختر الرقم الذي تريد طرده من الفريق:", {
        reply_markup: { inline_keyboard: buttons }
    });
});

tgBot.action(/^kick_team_num_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const targetNum = ctx.match[1];
    await unlinkPhoneSession(targetNum);
    ctx.reply(`✅ تم طرد الرقم \`${targetNum}\` من الفريق وإيقاف البوت عنده بنجاح 🍷.`, {
        parse_mode: 'Markdown',
        reply_markup: getTeamMenuKeyboard()
    });
});

tgBot.action("team_members_list", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const teamMembers = ownerTeam ? Array.from(ownerTeam.members) : [];
    if (teamMembers.length === 0) {
        return ctx.reply("⚠️ لا يوجد أعضاء مربوطون في الفريق حالياً 🍷.", {
            reply_markup: getTeamMenuKeyboard()
        });
    }
    const listText = teamMembers.map((n, idx) => `${idx + 1}. \`${n}\``).join('\n');
    ctx.reply(`👥 *أعضاء الفريق المربوطون:*\n\n${listText}`, {
        parse_mode: 'Markdown',
        reply_markup: getTeamMenuKeyboard()
    });
});

tgBot.action(/^unlink_num_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const num = ctx.match[1];
    await unlinkPhoneSession(num);
    ctx.reply(`✅ تم إلغاء ربط الرقم \`${num}\` بنجاح 🍷.`, { parse_mode: 'Markdown' });
});

tgBot.action("toggle_mode_public", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    isPublicMode = !isPublicMode;
    await ctx.reply(
        isPublicMode
            ? "🌐 تم تفعيل `.mode public`: البوت الآن متاح للجميع في واتساب 🍷."
            : "🔒 تم إرجاع البوت للمالك فقط في واتساب 🍷."
    );
});

tgBot.action("link_prompt", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    tgUserStates.set(ctx.from.id, { awaitingMainLinkPhone: true });
    ctx.reply("📱 أرسل الآن رقم واتساب الخاص بك مع رمز الدولة (مباشرة بدون علامة +، مثال: 2126xxxxxxxx):");
});

tgBot.action("list_sessions", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (linkedSessions.size === 0) {
        return ctx.reply("⚠️ لا توجد أي أرقام مربوطة حالياً 🍷.");
    }
    let activeCount = 0;
    let disconnectedCount = 0;

    linkedSessions.forEach((status) => {
        if (status.includes('متصل')) activeCount++;
        else disconnectedCount++;
    });

    let list = `📊 *إحصائيات الأرقام المربوطة بالبوت:* \n\n` +
               `🟢 الأرقام النشطة والمتصلة: *${activeCount}*\n` +
               `🔴 الأرقام المنقطعة أو المتوقفة: *${disconnectedCount}*\n` +
               `📱 إجمالي الأرقام المسجلة: *${linkedSessions.size}* 🍷`;

    ctx.reply(list, { parse_mode: 'Markdown' });
});

tgBot.action("owner_info", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    ctx.reply("بوت الخاص بـ مايكي 🍷. إذا كان هناك عطل ما، توصل معي على تلغرام: @maikiking");
});

tgBot.on('text', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    const text = ctx.message.text.trim();
    const stateObj = tgUserStates.get(ctx.from.id) || {};

    if (/^\d{10,15}$/.test(text)) {
        sessionTelegramMap.set(text, ctx.chat.id);
        const isForTeamMember = Boolean(stateObj.awaitingTeamMemberPhone);
        const isMainOwnerLink = Boolean(stateObj.awaitingMainLinkPhone);
        tgUserStates.delete(ctx.from.id);

        if (isForTeamMember) {
            if (!ownerTeam) ownerTeam = { ownerTgId: ctx.from.id, ownerPhone: null, members: new Set() };
            ownerTeam.members.add(text);
            await ctx.reply(`⏳ جاري توليد كود ربط للعضو \`${text}\`...`, { parse_mode: 'Markdown' });
            startCleanPairing(text, ctx, { isMainOwner: false, isTeamMember: true }).catch(err => console.error(err));
        } else {
            if (isMainOwnerLink && ownerTeam) {
                ownerTeam.ownerPhone = text;
            }
            await ctx.reply(`⏳ جاري توليد كود الربط المحسّن للرقم: \`${text}\`...`, { parse_mode: 'Markdown' });
            startCleanPairing(text, ctx, { isMainOwner: true, isTeamMember: false }).catch(err => console.error(err));
        }
    }
});

tgBot.launch();
console.log("Telegram Bot started successfully 🍷.");

async function startCleanPairing(phoneNumber, ctx, options = { isMainOwner: true, isTeamMember: false }) {
    const cleanNum = String(phoneNumber).replace(/[^0-9]/g, '');

    const oldSock = activeSockets.get(cleanNum);
    if (oldSock) {
        try { if (oldSock.ws && oldSock.ws.close) oldSock.ws.close(); } catch (_) {}
    }

    const sessionDir = `session_clean_${cleanNum}`;
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

    const sock = makeWASocket({
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu("Chrome"),
        markOnlineOnConnect: true,
        syncFullHistory: false
    });

    activeSockets.set(cleanNum, sock);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'open') {
            clearPairingTimer(cleanNum);
            pairingInProgressMap.delete(cleanNum);

            if (!options.isTeamMember && !sessionConnectedBefore.get(cleanNum)) {
                isPublicMode = false;
            }
            linkedSessions.set(cleanNum, 'متصل ونشط 🟢');
            sessionConnectedBefore.set(cleanNum, true);

            if (!openAnnouncedMap.get(cleanNum)) {
                openAnnouncedMap.set(cleanNum, true);
                if (options.isTeamMember) {
                    if (ownerTeam) ownerTeam.members.add(cleanNum);
                    await ctx.reply(`✅ تم ربط رقم العضو \`${cleanNum}\` بنجاح وإضافته للفريق 🍷!`, { parse_mode: 'Markdown' });
                } else {
                    await ctx.reply(
                        `تم ربط البوت 🍷 (\`${cleanNum}\`)`,
                        {
                            parse_mode: 'Markdown',
                            reply_markup: getPostLinkKeyboard(cleanNum)
                        }
                    );
                }
            }
        } else if (connection === 'close') {
            linkedSessions.set(cleanNum, 'منقطع 🔴');
            openAnnouncedMap.delete(cleanNum);
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const isLoggedOut = statusCode === DisconnectReason.loggedOut;

            if (isLoggedOut || (sessionConnectedBefore.get(cleanNum) === true && statusCode === 401)) {
                clearPairingTimer(cleanNum);
                pairingInProgressMap.delete(cleanNum);
                activeSockets.delete(cleanNum);
                try {
                    if (fs.existsSync(sessionDir)) {
                        fs.rmSync(sessionDir, { recursive: true, force: true });
                    }
                } catch (err) {}

                const tgChatId = sessionTelegramMap.get(cleanNum);
                if (tgChatId) {
                    try {
                        await tgBot.telegram.sendMessage(
                            tgChatId,
                            `⚠️ *تم تسجيل خروج الرقم* \n\nتم حذف ربط الرقم \`${cleanNum}\` من واتساب وحذف الجلسة بنجاح 🍷`,
                            { parse_mode: 'Markdown' }
                        );
                    } catch (e) {}
                }
                sessionConnectedBefore.delete(cleanNum);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    if (!sock.authState.creds.registered) {
        requestPairingCodeOnce(sock, cleanNum, ctx).catch(() => {});
    }

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        try {
            if (type !== 'notify') return;
            const m = messages[0];
            if (!m.message) return;

            const unwrappedRoot = unwrapMessageContent(m.message);
            const messageType = Object.keys(unwrappedRoot)[0];
            let body = '';
            if (messageType === 'conversation') body = unwrappedRoot.conversation;
            else if (messageType === 'extendedTextMessage') body = unwrappedRoot.extendedTextMessage.text;
            else if (messageType === 'imageMessage') body = unwrappedRoot.imageMessage.caption || '';
            else if (messageType === 'videoMessage') body = unwrappedRoot.videoMessage.caption || '';

            const from = m.key.remoteJid;
            const isGroup = from.endsWith('@g.us');
            const sender = m.key.participant || from;
            const botRawNumber = sock.user.id.split(':')[0].split('@')[0];
            const botNumber = botRawNumber + '@s.whatsapp.net';

            const isOwner =
                sender.includes(botRawNumber) ||
                sender.includes(cleanNum) ||
                m.key.fromMe;

            if (isGroup && !isOwner) {
                const isAntiLinksOn = antiLinksMap.get(from) === true;
                const isAntiContactsOn = antiContactsMap.get(from) === true;

                const hasLink = body.includes('http://') || body.includes('https://') || body.includes('wa.me/');
                const hasContact = messageType === 'contactMessage' || messageType === 'contactsArrayMessage';

                if ((isAntiLinksOn && hasLink) || (isAntiContactsOn && hasContact)) {
                    await sock.sendMessage(from, { delete: m.key }).catch(() => {});
                    await sock.
