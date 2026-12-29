// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "NoMercyLibass",
    platforms: [.iOS(.v15), .tvOS(.v15)],
    products: [.library(name: "NoMercyLibass", targets: ["NoMercyLibass", "Libass"])],
    targets: [
        .binaryTarget(name: "Libass", path: "libass.xcframework"),
        .target(
            name: "NoMercyLibass",
            dependencies: ["Libass"],
            resources: [.copy("default.ttf"), .copy("fallback")],
            linkerSettings: [
                .linkedLibrary("c++"), .linkedLibrary("iconv"),
                .linkedLibrary("z"), .linkedLibrary("bz2")
            ]
        )
    ]
)
