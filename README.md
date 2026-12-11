# 🤫 Hush

Decisioni di gruppo all'unanimità, in segreto.

Ogni evento (una cena, una serata, un film…) ha sempre gli stessi interruttori segreti: *Annulliamo*, *Chiudiamo prima*, *Cambiamo programma*, *Rimandiamo*.
Ognuno li accende o li spegne quando vuole, senza che nessuno lo sappia.
**Se tutti i partecipanti accendono lo stesso interruttore, la decisione compare a tutti.** Altrimenti non succede niente e nessuno saprà mai chi voleva cosa.

Nessuno deve "aprire una votazione": gli interruttori ci sono sempre, per tutti gli eventi.
Le scelte si cancellano da sole 24 ore dopo l'orario dell'evento.

---

## Come metterla online (circa 10 minuti, gratis)

L'app è fatta di soli file statici, ospitati su **GitHub Pages**.
I voti stanno in un database gratuito, **Firebase Realtime Database**, sempre acceso anche se i telefoni degli altri sono spenti.
Non c'è nessun server da scrivere o mantenere.

### 1. Crea il database Firebase

1. Vai su <https://console.firebase.google.com>, accedi con un account Google e fai **Aggiungi progetto**. Google Analytics non serve.
2. Nel menu a sinistra apri **Build → Realtime Database → Crea database**.
   - Località: `europe-west1` (Belgio).
   - Avvia in **modalità bloccata**.
3. Nella scheda **Regole** incolla il contenuto del file [`database.rules.json`](database.rules.json) e premi **Pubblica**.
4. Torna alla pagina principale del progetto (icona ⚙️ → **Impostazioni progetto**). In basso, alla voce "Le tue app", clicca l'icona **`</>`** (Web) e registra un'app. Il nome è libero e Hosting non serve.
5. Firebase ti mostra un blocco `firebaseConfig = { ... }`. Copia i valori dentro [`config.js`](config.js). Il campo importante è `databaseURL`, che finisce con `firebasedatabase.app`.

> Le chiavi in `config.js` non sono segrete: identificano solo il database. È normale che finiscano su GitHub.

### 2. Pubblica su GitHub Pages

1. Crea un repository su GitHub, ad esempio `hush`. Può essere pubblico.
2. Carica tutti i file di questa cartella:
   ```bash
   git init
   git add .
   git commit -m "Hush"
   git branch -M main
   git remote add origin https://github.com/TUO-UTENTE/hush.git
   git push -u origin main
   ```
3. Su GitHub apri **Settings → Pages**, scegli **Source: Deploy from a branch**, branch `main`, cartella `/ (root)`, poi **Save**.
4. Dopo un minuto l'app è su `https://TUO-UTENTE.github.io/hush/`.

### 3. Usala

1. Apri il link dal telefono, crea un gruppo e premi **Condividi link d'invito** per mandarlo agli amici (WhatsApp o altro).
2. Ognuno apre il link e scrive il suo nome. Non serve nessun account.
3. Facoltativo: dal menu del browser scegli **Aggiungi a schermata Home**, così si apre come un'app.

**Su iPhone l'app nella schermata Home e Safari non condividono i dati**, e i link si aprono sempre in Safari.
Per usare l'app:
1. Copia il link d'invito da WhatsApp. Se il gruppo l'avevi già aperto in Safari, premi **Copia link del gruppo** in fondo alla pagina del gruppo.
2. Apri Hush dalla schermata Home e premi **📋 Incolla link**.
3. Se eri già nel gruppo, scegli il tuo nome in "Sei già nel gruppo?".

### Provarla sul computer

Il codice deve essere servito da un indirizzo `http://localhost`: aprire direttamente il file `index.html` non funziona.

```bash
python -m http.server 8000
# poi apri http://localhost:8000
```

---

## Come funziona il segreto

- Un voto viene salvato come un codice, ad esempio `a91f…`, calcolato dal nome dell'evento, dall'opzione e dalla persona. Nel database non c'è scritto "Marco vuole annullare".
- L'app non mostra mai conteggi parziali ("2 su 4") né gli orari dei voti.
- Quando esistono i codici di **tutti** i partecipanti per la stessa opzione, l'app segna l'evento come deciso. Da quel momento tutti vedono il risultato.
- Il link d'invito contiene un codice di gruppo di 20 caratteri casuali: senza quel codice non si legge niente.

**Limite noto, accettato di proposito:** chi ha competenze tecniche, è già nel gruppo e si impegna può risalire ai voti degli altri, perché i codici si possono ricalcolare. Per un'app tra amici è un compromesso ragionevole e permette di non avere un server.

Altre cose utili da sapere:

- Le opzioni del gruppo si cambiano da ⚙️. Valgono per tutti gli eventi del gruppo.
- Se cambi telefono, riapri il link d'invito e premi il tuo nome in "Sei già nel gruppo?".
- Contano solo i partecipanti dell'evento. Se togli qualcuno dai partecipanti, l'unanimità si ricalcola su chi resta.
- **Notifiche push**: si attivano dalla pagina iniziale, con **🔔 Attiva notifiche**. Arrivano quando c'è un nuovo evento e quando siete tutti d'accordo. Su iPhone funzionano solo se apri Hush dalla schermata Home (iOS 16.4 o successivo). Le invia un piccolo servizio separato, descritto in [`push/README.md`](push/README.md).

## File

| File | Cosa fa |
|---|---|
| `index.html`, `style.css` | Pagina e grafica |
| `app.js` | Tutta la logica |
| `config.js` | Dati del tuo database Firebase (**da compilare**) |
| `database.rules.json` | Regole di accesso da incollare in Firebase |
| `manifest.webmanifest`, `sw.js`, `icon*` | Servono per "Aggiungi a schermata Home" e per mostrare le notifiche |
| `push/` | Servizio che invia le notifiche (Cloudflare Worker) |

Per cambiare nome all'app basta sostituire "Hush" in `index.html`, `manifest.webmanifest` e nella costante `APP` in `app.js`.
