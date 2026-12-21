# Test Stacktether with a demo stack

This example needs only Node.js. The components listen on localhost ports 18431, 18432, and 18433, so leave those ports free while testing.

From the repository root:

```powershell
npm run build
node examples/demo-stack/verify.cjs
```

The verifier uses a temporary STACKTETHER_HOME, launches the compiled CLI, and prints a PASS line for each scenario. It races two detached launches and checks for exactly one supervisor and one migration. It also hides the runtime snapshot and verifies a second supervisor cannot start. It checks that a dry run starts nothing, a port conflict prevents startup, a normal launch leaves the optional worker off, explicit opt-in starts it, logs persist, and down releases the three ports. It also intentionally fails the migration and verifies that the API and frontend never start and the store stops. On failure, the verifier prints the retained state directory for investigation.

The store waits before opening its port and rejects data requests until the migration succeeds. The API checks the store and opens its own HTTP listener after a delay. The frontend calls the API before printing WEB_READY. The final browser response travels through both services, so a green status alone is insufficient to pass the test.

To try the same project yourself in PowerShell, start a fresh terminal at the repository root:

```powershell
npm run build
$env:STACKTETHER_HOME = Join-Path $env:TEMP ("stacktether-demo-" + [guid]::NewGuid())
Set-Location examples/demo-stack
node ../../dist/bin.js up --dry-run
node ../../dist/bin.js up --detach
node ../../dist/bin.js status
Invoke-RestMethod http://127.0.0.1:18433/
node ../../dist/bin.js logs --only migrate
node ../../dist/bin.js down
```

Expect the HTTP response to read **web: hello from Stacktether**. Run down before closing the terminal or running the verifier. You can also use up without --detach to watch it in the foreground, then press Ctrl+C.

This is an acceptance test for the main multi-service lifecycle. The regular npm test suite covers additional behavior. Real frameworks, minimum Node support, and recovery across platforms still need separate validation.
