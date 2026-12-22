// swift-tools-version: 6.2
// The local model's second engine, for Apple silicon only: Apple's MLX behind the few HTTP calls the runtime makes of its first one
// (llama.cpp's `llama-server`). No Python: a program, its Metal library beside it, and the weights in MLX's own form.
import PackageDescription

let package = Package(
    name: "local-engine-mlx",
    platforms: [.macOS(.v14)],
    dependencies: [
        // main at 2026-12-21: the last release (3.33.0) doesn't read LFM3-VL yet.
        .package(url: "https://github.com/ml-explore/mlx-swift-lm", revision: "0566fdf778ca83ef14a2f0f7a8d7444da4891163"),
        .package(url: "https://github.com/huggingface/swift-transformers", from: "1.3.0"),
    ],
    targets: [
        .executableTarget(
            name: "local-engine-mlx",
            dependencies: [
                .product(name: "MLXLLM", package: "mlx-swift-lm"),
                .product(name: "MLXVLM", package: "mlx-swift-lm"),
                .product(name: "MLXLMCommon", package: "mlx-swift-lm"),
                .product(name: "MLXHuggingFace", package: "mlx-swift-lm"),
                .product(name: "Tokenizers", package: "swift-transformers"),
            ],
            swiftSettings: [.swiftLanguageMode(.v5)])
    ]
)
