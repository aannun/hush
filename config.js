// Configurazione del database Firebase (vedi README.md, passo 1).
// Questi valori non sono segreti: identificano solo il database.
export const firebaseConfig = {
  apiKey: "AIzaSyAdxGGHY4UTfV2fmm_rwonvyUjOxK-0Z-4",
  authDomain: "apphush-97c78.firebaseapp.com",
  databaseURL: "https://apphush-97c78-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "apphush-97c78",
  storageBucket: "apphush-97c78.firebasestorage.app",
  messagingSenderId: "1006010824051",
  appId: "1:1006010824051:web:defb901b9f79a93d5d4106",
};

// Notifiche push (vedi push/README.md). Se server è vuoto, le notifiche sono spente.
export const pushConfig = {
  server: "https://hush-push.aannun.workers.dev",
  vapidPublicKey: "BJM-WS3fbokvUfbxwG6bez_LiYsP5zGEzsXNvIjrrSDGyzL70kfHA0iw6ReoB8Yy8e1kVn39qLJyCICs7cY4LbU",
};
