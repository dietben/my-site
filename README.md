# Life tracker setup

Do this once, on a laptop. Menu names in Firebase and GitHub change sometimes, so look for the closest match.

## 1. Create the Firebase project
1. Go to https://console.firebase.google.com and sign in with your Google account.
2. Create a project. Any name works. You can turn Google Analytics off. Stay on the free **Spark** plan.

## 2. Turn on login and the database
1. Open **Authentication** (under Build or Security), click **Get started**, choose **Google**, enable it, pick a support email, and save.
2. Open **Firestore Database**, click **Create database**, pick a US location, and choose **production mode**.
3. Open the **Rules** tab. Delete what's there, paste everything from `firestore.rules`, change `you@gmail.com` to your email, and click **Publish**.

## 3. Add your config
1. In **Project settings** (gear icon), under **Your apps**, click the web icon `</>`. Register the app. Skip Firebase Hosting.
2. Firebase shows a `firebaseConfig` block. Copy its values into `firebase-config.js`, replacing every `PASTE_...`. Save.

These values are safe to put in a public repository. Your rules are what protect your data.

## 4. Upload to GitHub
1. At https://github.com create a new **public** repository, for example `life-tracker`.
2. Click **uploading an existing file** (or **Add file > Upload files**), drag in all the files, and click **Commit changes**.

## 5. Turn on GitHub Pages
1. In the repository, open **Settings > Pages**.
2. Under **Source** choose **Deploy from a branch**, then branch **main**, folder **/ (root)**, and save.
3. Wait a few minutes. Your address will be `https://YOURNAME.github.io/life-tracker/`.

## 6. Authorize your domain
In Firebase: **Authentication > Settings > Authorized domains > Add domain**. Enter `YOURNAME.github.io` only, with no `https://` and no folder name.

## 7. Use it
Open your address and sign in on each device. On a phone, use **Add to Home Screen** from the browser menu.

Sign in and open the site once while you have signal. After that it works offline and syncs when you reconnect. Signing in itself needs a connection, so don't sign out before the gym.

## Good to know
- **Export backup** downloads all your data as a JSON file. There is no import button.
- After you upload a changed file, reload twice to see it.
- Opening `index.html` straight from your computer won't work. Use the GitHub address.
- "unauthorized-domain" error: redo step 6. "permission-denied": check the email in your rules.
- If the sign-in popup is blocked, allow popups, or try Safari or Chrome directly.
