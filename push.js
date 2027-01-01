const { initializeApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");
const fs = require("fs");
const path = require("path");

const KEY_PATH = path.join(__dirname, "firebase-key.json");
let firebaseReady = false;

if (fs.existsSync(KEY_PATH)) {
  try {
    const serviceAccount = require(KEY_PATH);
    initializeApp({
      credential: cert(serviceAccount),
    });
    firebaseReady = true;
    console.log("[PUSH] Firebase Admin подключён");
  } catch (err) {
    console.error("[PUSH] Ошибка инициализации Firebase:", err.message);
  }
} else {
  console.warn("[PUSH] Файл firebase-key.json не найден — пуши отключены");
}

function getGroupSnapshot(data, group) {
  const factData = data?.fact?.data;
  if (!factData || typeof factData !== "object") return null;

  const gpvKey = `GPV${group}`;
  const snapshot = {};
  for (const ts of Object.keys(factData).sort()) {
    if (factData[ts]?.[gpvKey]) {
      snapshot[ts] = factData[ts][gpvKey];
    }
  }
  return JSON.stringify(snapshot);
}

async function notifyScheduleChanges(oldData, newData, groups) {
  if (!firebaseReady || !oldData || !newData) return;

  for (const group of groups) {
    const oldSnap = getGroupSnapshot(oldData, group);
    const newSnap = getGroupSnapshot(newData, group);

    if (!oldSnap || !newSnap || oldSnap === newSnap) continue;

    const topic = `group_${group.replace(".", "_")}`;
    try {
      await getMessaging().send({
        topic,
        notification: {
          title: `⚡ Оновлено графік (група ${group})`,
          body: "З'явились зміни у графіку відключень. Відкрийте додаток, щоб перевірити.",
        },
        android: {
          priority: "high",
        },
      });
      console.log(`[PUSH] Отправлено обновление в топик ${topic}`);
    } catch (err) {
      console.error(`[PUSH] Ошибка отправки в ${topic}:`, err.message);
    }
  }
}

module.exports = { notifyScheduleChanges };
