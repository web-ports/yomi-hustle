extends Node
# Added by the web loader to every game it starts. Runs after the game's own
# autoloads. Keep web-only fixes here (or in files this script loads).

func _ready():
	print("[webport] patch loaded into ", ProjectSettings.get_setting("application/config/name"))
	if OS.has_feature("JavaScript"):
		JavaScript.eval("window.webportPatchLoaded = true; window.dispatchEvent(new Event('webport-ready'));", true)
