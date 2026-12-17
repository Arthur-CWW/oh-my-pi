import AppKit
import Foundation

// This process is the stable, user-installed GUI identity that owns the TCC-facing
// native server child. It intentionally creates no windows and never activates.
let home = FileManager.default.homeDirectoryForCurrentUser.path
let executableCandidates = [
    URL(fileURLWithPath: home).appendingPathComponent(".local/state/nix/profiles/omp/bin/omp").path,
    URL(fileURLWithPath: home).appendingPathComponent(".nix-profile/bin/omp").path,
    "/run/current-system/sw/bin/omp",
]
guard let executable = executableCandidates.first(where: {
    FileManager.default.isExecutableFile(atPath: $0)
}) else {
    fputs("OMP Mac Bridge: no executable omp found in the OMP Nix profile, ~/.nix-profile, or /run/current-system/sw/bin\n", stderr)
    exit(1)
}
let stateDirectory = URL(fileURLWithPath: home).appendingPathComponent(".omp-computer")
let socketPath = stateDirectory.appendingPathComponent("satellite.sock").path

NSApplication.shared.setActivationPolicy(.prohibited)

// macOS privacy grants belong to this app, not to the (rebuilt) omp child. Ask for whatever is
// missing once per launch, so the user only has to click Allow or flip the System Settings toggle.
// Granted access returns without UI. KeepAlive relaunches a failing bridge every 15 s, so a stamp
// limits prompts to once per 10 minutes rather than repeating them in a crash loop.
func requestMissingPrivacyAccess() {
    let missingAccessibility = !AXIsProcessTrusted()
    let missingScreenRecording = !CGPreflightScreenCaptureAccess()
    let missingPostEvent = !CGPreflightPostEventAccess()
    guard missingAccessibility || missingScreenRecording || missingPostEvent else { return }
    let stamp = stateDirectory.appendingPathComponent("privacy-requested-at").path
    if let attributes = try? FileManager.default.attributesOfItem(atPath: stamp),
       let last = attributes[.modificationDate] as? Date,
       Date().timeIntervalSince(last) < 600 {
        return
    }
    // The satellite requires this directory to be private; create it that way if it is missing.
    try? FileManager.default.createDirectory(
        atPath: stateDirectory.path, withIntermediateDirectories: false,
        attributes: [.posixPermissions: 0o700])
    FileManager.default.createFile(atPath: stamp, contents: Data())
    fputs("OMP Mac Bridge: requesting missing macOS privacy access (Accessibility: \(missingAccessibility), Screen Recording: \(missingScreenRecording), event posting: \(missingPostEvent))\n", stderr)
    if missingAccessibility {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
    }
    if missingScreenRecording { _ = CGRequestScreenCaptureAccess() }
    if missingPostEvent { _ = CGRequestPostEventAccess() }
}
requestMissingPrivacyAccess()

let child = Process()
child.executableURL = URL(fileURLWithPath: executable)
child.arguments = ["__omp_worker_computer_serve", "--socket", socketPath]
do {
    try child.run()
} catch {
    fputs("OMP Mac Bridge: cannot start \(executable): \(error)\n", stderr)
    exit(1)
}

// Make termination events observable here rather than terminating the parent first.
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let queue = DispatchQueue(label: "dev.arthur.omp.macbridge.signals")
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: queue)
let interrupt = DispatchSource.makeSignalSource(signal: SIGINT, queue: queue)
let stop: () -> Void = {
    if child.isRunning { child.terminate() }
}
term.setEventHandler(handler: stop)
interrupt.setEventHandler(handler: stop)
term.resume()
interrupt.resume()

child.waitUntilExit()
exit(child.terminationStatus)
