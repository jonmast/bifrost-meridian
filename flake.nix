{
  description = "bifrost-meridian dev shell: the tools scripts/check.sh needs";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # Docker comes from the host. On Linux the shell also carries rootless
      # Podman, whose API socket (`podman system service`) stands in for it.
      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            # Each module's go.mod picks its exact toolchain (GOTOOLCHAIN=auto).
            go_1_27
            bun
            nodejs_24
            kubernetes-helm
            kubeconform
            yq-go
            git
            gnumake
            # Blood Meridian: blood-meridian/scripts/blood fetches the pinned
            # Blood release, which compiles and links with Clang and lld.
            curl
            clang_19
            lld_19
          ] ++ lib.optionals stdenv.hostPlatform.isLinux [ podman ];
          # The shell also puts the unwrapped clang-19 on PATH, which Blood
          # would pick by name and which can't find libc; use the wrapper.
          BLOOD_CC = "${pkgs.clang_19}/bin/clang";
        };
      });
    };
}
