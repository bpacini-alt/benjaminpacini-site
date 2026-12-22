# benjaminpacini.com

Source for Benjamin Pacini's website.

- `site/` is the website. Cloudflare serves this folder at benjaminpacini.com (see `wrangler.jsonc`).
  - `site/index.html` is the landing page: a card for each textbook, a "Course resources" list, then a short "More from me" list.
  - `site/assets/` holds the headshot and the two cover thumbnails.
  - `site/edcor200/` is the EDCOR 200 course page (benjaminpacini.com/edcor200/). Each activity gets its own folder under it, such as `danielson/` for the Teaching Practice Sort & Match Lab. To add one, make a new folder with an `index.html` and add a card to `site/edcor200/index.html`.
- `site/ta-application/` is the TA application form (https://benjaminpacini.com/ta-application/). Submissions go to the `TA_APPLICATIONS_DB` database through `src/index.js`.
- `site/ta-review/` holds three password-protected review pages that share `review.js` and `review.css`:
  - https://benjaminpacini.com/ta-review/ full applications with names (Benjamin's password)
  - https://benjaminpacini.com/ta-review/summary/ names, candidate names and everyone's ratings (Benjamin's password)
  - https://benjaminpacini.com/ta-review/ta/ applications with names, emails and dates removed, with each rater's ratings at the bottom of every candidate (five questions 1–4, plus an overall vibe from hard no to definite yes) (TA password or Benjamin's). The old `/ta-review/rate/` address forwards here.
  The two passwords are Cloudflare secrets, `OWNER_REVIEW_PASSWORD` and `TA_REVIEW_PASSWORD`, and are never stored in this repository. Each real applicant gets a permanent random tree name ("Candidate Aspen"), and every page lists candidates alphabetically by it.
- `archive/` holds the original Google Site, preserved before the migration. It is never published.

The textbooks live in their own repositories and on their own subdomains:

- EDCOR 310, *The Science of Learning*: `bpacini-alt/edcor-310-textbook`, learning.benjaminpacini.com
- Econ 150, *Principles of Microeconomics*: `bpacini-alt/Econ-150-textbook`, econ.benjaminpacini.com

The cover thumbnails are smaller copies of each book's `build/cover-web.png`. If a cover changes, regenerate the thumbnail here too.

The photo is Benjamin's Mistborn portrait, shown whole at 4:5.

## Student sign-in and the student record

Students can sign in with their BYU-Idaho Google account so their textbook progress follows them across devices. Progress is saved only for @byui.edu accounts. Anyone else can still read the books, with progress saved in their own browser as before.

- `src/students.js` does the sign-in (Google, `/api/auth/*`) and keeps each student's record (`/api/record*`) in the `STUDENT_RECORDS_DB` database. It creates its own tables the first time it runs.
- `site/assets/student-record.js` is the one script both textbooks load from benjaminpacini.com. It copies a book's progress keys (browser keys starting `etb:`, `textbook-reader-progress:`, or `pp:`, except `pp:session`) to the record and brings them back on other devices. For each key the newer copy wins. It never changes how a book scores anything. Reader settings (font, theme) stay per device.
- `site/signin/` is the sign-in page: the first-time step where students pick their class and semester and confirm they know Benjamin Pacini and his TAs can see their progress, plus "Change class" and "Sign out."
- `site/signin/test/` is a hidden test page (not linked anywhere).
- `site/record/` opens a submission link (`/record/?c=…`). A student's **Submit** freezes a copy of their progress and gives them a link to paste into Canvas. Only that student and the addresses in `ADMIN_EMAILS` (Benjamin and his TAs) can open it.

**Settings in Cloudflare (benjaminpacini-site Worker):**

- Secret `GOOGLE_CLIENT_SECRET`: from the "Textbook sign-in" client in the Google Cloud project "Pacini Textbooks" (Benjamin's personal Gmail). Set it under **Settings** → top-level **Variables and Secrets**, Type **Secret**.
- `GOOGLE_CLIENT_ID` and `ADMIN_EMAILS` are plain settings in `wrangler.jsonc` (not secrets).
- The D1 database `student-records`, bound as `STUDENT_RECORDS_DB` in `wrangler.jsonc`.

Until all three are in place, sign-in stays off and the books behave as they always have.

**Google settings:** the Branding page lists the home page `https://benjaminpacini.com`, the privacy policy `https://benjaminpacini.com/privacy/` (linked from the landing page footer, which Google requires), and the terms `https://benjaminpacini.com/terms/`, with `benjaminpacini.com` as the authorized domain. No logo: uploading one would require Google's brand review. If the record starts saving anything new, update the privacy policy to match. The client's only authorized redirect URI is `https://benjaminpacini.com/api/auth/callback`, so sign-in works on the live site only, not on pull-request previews. The app asks Google only for name and email and must be published ("In production").

**Who sees what:** each student sees only their own record. The addresses in `ADMIN_EMAILS` (Benjamin and his TAs; the privacy policy tells students TAs can see their progress) can open any submission link. When TAs change, update the list. There is no roster view yet; it will read the same tables when it's built.

## Progress check page (`/check/`)

For Benjamin and his TAs: drop in the progress files students export from **My Data** in the textbooks (single `.json` files, or the zip from Canvas's **Download Submissions**). The page groups files by student (Canvas file names carry the student; otherwise the name inside the file), checks each file's seal, and compares each file with the student's previous one: answers dated before the earlier file should already be in it unless a combine from another device explains them, and no answer can be dated after its file was exported. Across the class, it flags answers that appear (to the millisecond) in two students' files, devices that appear in two students' files, and, with **Semester started** set, answers dated before the semester (a file from someone who took the course earlier). A combine explains older answers only when they aren't shared with another student or from before the semester. A file that was edited shows "—" instead of numbers. **Download table (CSV)** saves the summary for grading. Everything runs in the browser; nothing is uploaded, and the page isn't linked anywhere or indexed.

The seal check (`FORMAT`, `SALT`, `canonical`, `sealOf`) must match `mydata/my-data.js` in the textbook repositories. If one changes, change the other.

## Open tasks

- **Save the old Google Site's images before deleting the site (moved here December 22, 2026 from the textbooks' priorities lists).** `archive/google-site-2026-10-20/` has every page's HTML and every embedded Drive file, but none of the pictures shown on the pages. About 40 pages still load their images from Google's servers, so they would lose them if the Google Site were deleted. Next action: download the images with a browser (Claude's shell can't reach Google Sites), save them in a new folder beside the archive, and point the archived pages, or the manifest, at the local copies. **Don't delete the Google Site until this is done.**
