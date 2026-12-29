# Firebase attendance and WhatsApp notifications

This backend adds Firestore security rules, an attendance-write WhatsApp trigger,
and a Super Admin-only callable to retry failed recipient deliveries. The
existing PWA is not connected to Firestore by this change; these functions run
only after attendance documents are written to Firestore.

## Deploy

1. Select the Firebase project with `firebase use --add`.
2. Install the Cloud Functions dependencies with `npm --prefix functions install`.
3. Store the WhatsApp credentials in Firebase Secret Manager. The CLI prompts
   for each value:

   ```sh
   firebase functions:secrets:set WHATSAPP_CLOUD_API_TOKEN
   firebase functions:secrets:set WHATSAPP_PHONE_NUMBER_ID
   ```

4. In Firestore, create `config/whatsapp_attendance` with `loginEnabled`,
   `logoutEnabled`, `superAdminPhone`, and `coAdminPhone`. Use verified phone
   numbers in E.164 format. Optional fields are `loginTemplate`,
   `logoutTemplate`, and `languageCode`.
5. Ensure each Super Admin has a `users/{uid}` profile with `role:
   "super_admin"` and `active: true`, or assign the verified
   `superAdmin: true` custom claim using a trusted Admin SDK environment.
6. Approve `guram_optics_employee_login_alert` and
   `guram_optics_employee_logout_alert` in WhatsApp Manager.
7. Deploy the rules and functions:

   ```sh
   firebase deploy --only firestore:rules,functions
   ```

## Attendance document shape

The trigger watches `attendance/{recordId}`. It sends a notification only when
`loginAt` or `logoutAt` transitions from unset to set. Include `employeeUid`,
`employeeName`, `employeeId`, `designation`, `workplaceName`, `date`,
`loginTime`, `logoutTime`, and `durationText` as applicable.

Notifications are recorded in `whatsapp_notifications` under IDs such as
`att_login_{recordId}`. The callable `retryFailedWhatsAppNotification` accepts
`{ eventId }`, retries only deliveries whose status is `failed`, and increments
the attempt count. Call it from a signed-in client using Firebase
`httpsCallable`; only an authenticated Super Admin can invoke it. On success
it returns `{ eventId, retriedRecipientKeys, completed }`.

The Firestore rules deny client writes to notification records and permanent
deletes for attendance and financial entries. Configure a trusted backend for
any administrative operations that require those writes.
