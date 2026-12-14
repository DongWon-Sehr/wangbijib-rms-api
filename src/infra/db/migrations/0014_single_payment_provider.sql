-- One deposit provider at a time: where both were switched on, PayPal (the default the API already picked) stays.
UPDATE "payment_provider_settings" SET "enabled" = false, "updated_at" = now()
WHERE "code" = 'stripe' AND EXISTS (SELECT 1 FROM "payment_provider_settings" WHERE "code" = 'paypal' AND "enabled");
