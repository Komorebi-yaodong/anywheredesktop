// swift-tools-version:5.10
// The Mac client: anywhere-computer-agent, a small resident server on the Mac that the core drives over HTTP, as it drives
// linux/agent.py in the Ubuntu VM. AnywhereComputerCore is plain Swift and builds on Linux too;
// AnywhereComputerMac holds what only a Mac has (ScreenCaptureKit, CGEvent, Accessibility, AppKit, AVFoundation) and is empty
// elsewhere.
import PackageDescription

let package = Package(
    name: "AnywhereComputer",
    platforms: [.macOS("15.0")],
    products: [
        .executable(name: "anywhere-computer-agent", targets: ["anywhere-computer-agent"]),
        .library(name: "AnywhereComputerCore", targets: ["AnywhereComputerCore"]),
    ],
    dependencies: [
        // libwebp (BSD-3-Clause) packaged for SwiftPM: WebP's lossless writer, which ImageIO lacks
        .package(url: "https://github.com/SDWebImage/libwebp-Xcode", exact: "1.6.0"),
    ],
    targets: [
        .target(name: "AnywhereComputerCore"),
        .target(name: "AnywhereComputerMac", dependencies: [
            "AnywhereComputerCore",
            .product(name: "libwebp", package: "libwebp-Xcode", condition: .when(platforms: [.macOS])),
        ]),
        .executableTarget(name: "anywhere-computer-agent", dependencies: ["AnywhereComputerCore", "AnywhereComputerMac"]),
    ]
)
