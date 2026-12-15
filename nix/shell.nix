{ pkgs ? import <nixpkgs> {}, nodejs ? null, pnpm ? null }:
let
  manifest = builtins.fromJSON (builtins.readFile ../package.json);
  nodePin = builtins.replaceStrings [ "\n" "\r" ] [ "" "" ] (builtins.readFile ../.nvmrc);
  minimumVersion = name: range:
    let matched = builtins.match ">=([0-9]+\\.[0-9]+\\.[0-9]+)" range;
    in if matched == null then
      throw "gdl-shell: review the unsupported ${name} engine range ${range} in package.json."
    else builtins.head matched;
  # The Nix shell tracks the contributor pin on the newer Node line.
  nodeMinimum = minimumVersion "Node" (pkgs.lib.last (pkgs.lib.splitString " || " manifest.engines.node));
  pnpmMinimum = minimumVersion "pnpm" manifest.engines.pnpm;
  pnpmMajor = pkgs.lib.versions.major (pkgs.lib.removePrefix "pnpm@" manifest.packageManager);

  selectedNode = if nodejs != null then nodejs
    else if builtins.hasAttr "nodejs_26" pkgs then pkgs.nodejs_26
    else throw "gdl-shell: nixpkgs has no nodejs_26. Supply a genuine nodejs derivation >= ${nodePin}, or use a suitable nixpkgs package set.";
  selectedPnpm = if pnpm != null then pnpm
    else if builtins.hasAttr "pnpm_${pnpmMajor}" pkgs then builtins.getAttr "pnpm_${pnpmMajor}" pkgs
    else throw "gdl-shell: nixpkgs has no pnpm_${pnpmMajor}. Supply a compatible pnpm derivation >= ${pnpmMinimum}.";
in
if !pkgs.lib.versionAtLeast nodePin nodeMinimum then
  throw "gdl-shell: .nvmrc (${nodePin}) is below the enforced Node minimum ${nodeMinimum}; align the contributor pin."
else if !pkgs.lib.isDerivation selectedNode || !(selectedNode ? version) then
  throw "gdl-shell: nodejs must be a genuine Node derivation with its actual version; do not relabel an older runtime."
else if !pkgs.lib.versionAtLeast selectedNode.version nodePin then
  throw "gdl-shell: Node ${selectedNode.version} is below .nvmrc ${nodePin}. Supply a newer nodejs derivation or a suitable nixpkgs package set."
else if !pkgs.lib.isDerivation selectedPnpm || !(selectedPnpm ? version) then
  throw "gdl-shell: pnpm must be a genuine derivation with its actual version."
else if !pkgs.lib.versionAtLeast selectedPnpm.version pnpmMinimum
  || pkgs.lib.versions.major selectedPnpm.version != pnpmMajor then
  throw "gdl-shell: pnpm ${selectedPnpm.version} does not match packageManager ${manifest.packageManager} and minimum ${pnpmMinimum}; supply a compatible pnpm_${pnpmMajor} derivation."
else pkgs.mkShell {
  name = "gdl-shell";

  nativeBuildInputs = with pkgs; [
    selectedNode
    # pnpm 12 is a native binary. Its scripts use Node from PATH.
    selectedPnpm
    rustc
    cargo
    rustfmt

    pkg-config
    gcc
  ];

  buildInputs = with pkgs; [
    openssl
    openssl.dev
  ];
}
