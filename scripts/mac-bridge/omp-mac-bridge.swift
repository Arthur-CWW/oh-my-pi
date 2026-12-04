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
let socketPath = URL(fileURLWithPath: home)
    .appendingPathComponent(".omp-computer/satellite.sock").path

NSApplication.shared.setActivationPolicy(.prohibited)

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
