# The native viewer, built with the command-line tools alone (no Gradle, CMake, Android Studio or Xcode): for the headset (src/ with
# src/openxr/ and src/android/), and as a window on the Mac (src/ with src/mac/). As the engine's are, a platform's own headers are found
# by the include path.
#   make          the APK
#   make mac      the Mac's window (build/mac/xrviewer); make runmac: and start it
#   make physicstest, make epatest: the physics and the engine's GJK + EPA checked, on the Mac (with -quest after: on the headset)
#   make deploy   install it on the headset (adb), and forward its 127.0.0.1:8440 to this computer's (VS Code's headset server)
#   make run      deploy and start it
#   make log      follow its log (the app's tag, the engine's, and a crash's report: libc and DEBUG, fatal lines only)

ANDROID_HOME := /opt/homebrew/share/android-commandlinetools
NDK          := $(ANDROID_HOME)/ndk/27.0.12077973
TOOLCHAIN    := $(NDK)/toolchains/llvm/prebuilt/darwin-x86_64
BUILD_TOOLS  := $(ANDROID_HOME)/build-tools/$(shell ls $(ANDROID_HOME)/build-tools | tail -n 1)
PLATFORM_JAR := $(ANDROID_HOME)/platforms/android-32/android.jar

CXX       := $(TOOLCHAIN)/bin/aarch64-linux-android29-clang++
CC        := $(TOOLCHAIN)/bin/aarch64-linux-android29-clang
AAPT2     := $(BUILD_TOOLS)/aapt2
ZIPALIGN  := $(BUILD_TOOLS)/zipalign
APKSIGNER := $(BUILD_TOOLS)/apksigner
ADB_TOOL  := $(ANDROID_HOME)/platform-tools/adb
# (the headset, whatever else is connected; looked for only when used)
QUEST      = $(or $(shell $(ADB_TOOL) devices -l | awk '/model:Quest/ {print $$1; exit}'),$(error no Quest is connected))
ADB        = $(ADB_TOOL) -s $(QUEST)

# Meta's SDK (its own headers are not needed yet; the extension headers will be) and the Khronos headers and loader it ships through Gradle's cache
META_SDK  := /Volumes/DevSSD/dev/github/Meta-OpenXR-SDK
GLUE_DIR  := $(NDK)/sources/android/native_app_glue

OPENXR_INC := $(firstword $(wildcard $(HOME)/.gradle/caches/transforms-*/*/transformed/openxr_loader_for_android-*/prefab/modules/headers/include))
OPENXR_SO  := $(firstword $(wildcard $(HOME)/.gradle/caches/transforms-*/*/transformed/openxr_loader_for_android-*/prefab/modules/openxr_loader/libs/android.arm64-v8a/libopenxr_loader.so))

# The engine (SVN working copy): only the files the viewer needs, built with its own include paths and no warnings. $(1): its platform
ISO       := /Volumes/DevSSD/dev/shared
ISO_INC    = -I$(ISO) -I$(ISO)/common -I$(ISO)/filetypes -I$(ISO)/systems -I$(ISO)/platforms/$(1) -I$(ISO)/platforms/opengl -I$(ISO)/platforms/clang
ISO_SRCS   = platforms/opengl/_graphics.cpp platforms/$(1)/platform.cpp platforms/$(1)/sockets.cpp platforms/$(1)/_thread.cpp \
             common/base/defs.cpp common/iso/iso.cpp common/allocators/tlsf.cpp common/extra/json.cpp common/maths/simplex.cpp

PKG       := com.isopodlabs.xrviewer
OUT       := build
SO        := $(OUT)/libxrviewer.so
APK       := $(OUT)/xrviewer.apk
STAGE     := $(OUT)/stage
ASSETS    := $(OUT)/assets

# The hand menu's faces, baked into the APK so they need no connection: its icons, in engine.cpp's ICON_* order, and a font for the
# captions (the one VS Code's own atlases take on a Mac)
ICONS     := fit floor physics room soft
FONT      := /System/Library/Fonts/Helvetica.ttc
MENU      := $(ASSETS)/menu.bin

OBJ  := $(OUT)/android
SRCS := $(wildcard src/*.cpp src/openxr/*.cpp src/android/*.cpp)
OBJS := $(SRCS:src/%.cpp=$(OBJ)/%.o) $(OBJ)/android_native_app_glue.o $(patsubst %.cpp,$(OBJ)/iso/%.o,$(call ISO_SRCS,android) platforms/android/jni_helper.cpp)

FLAGS    := -g -O1 -fPIC -MMD -MP -DANDROID -I$(GLUE_DIR) -isystem $(OPENXR_INC) -I$(META_SDK)/OpenXR
# our own files see the engine's headers as system headers, so they keep their warnings and the engine's are not shown
WARN     := -std=gnu++20 -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers
CXXFLAGS := $(WARN) -Isrc/android $(FLAGS) $(subst -I,-isystem ,$(call ISO_INC,android))
ISO_CXXFLAGS := -std=gnu++20 -w $(FLAGS) $(call ISO_INC,android)
LDFLAGS  := -shared -Wl,--no-undefined -static-libstdc++ -Wl,--build-id=sha1 -Wl,-z,max-page-size=16384 $(OPENXR_SO) \
            -landroid -llog -lEGL -lGLESv3 -lcamera2ndk -lmediandk

.PHONY: all deploy run log clean compdb
all: $(APK)

$(OBJ)/%.o: src/%.cpp
	@mkdir -p $(dir $@)
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(OBJ)/iso/%.o: $(ISO)/%.cpp
	@mkdir -p $(dir $@)
	$(CXX) $(ISO_CXXFLAGS) -c $< -o $@

$(OBJ)/android_native_app_glue.o: $(GLUE_DIR)/android_native_app_glue.c
	@mkdir -p $(dir $@)
	$(CC) $(FLAGS) -c $< -o $@

$(SO): $(OBJS)
	$(CXX) $(OBJS) $(LDFLAGS) -o $@

$(MENU): $(ICONS:%=icons/%.svg) tools/menuatlas.ts ../src/glyphatlas.ts
	@mkdir -p $(dir $@)
	cd .. && TS_NODE_TRANSPILE_ONLY=1 npx ts-node xrviewer/tools/menuatlas.ts xrviewer/$@ $(FONT) $(ICONS:%=xrviewer/icons/%.svg)

$(APK): $(SO) $(MENU) AndroidManifest.xml Makefile
	rm -rf $(STAGE) && mkdir -p $(STAGE)/lib/arm64-v8a
	$(AAPT2) link -I $(PLATFORM_JAR) --manifest AndroidManifest.xml -A $(ASSETS) --min-sdk-version 29 --target-sdk-version 32 --debug-mode -o $(STAGE)/unaligned.apk
	cp $(SO) $(OPENXR_SO) $(STAGE)/lib/arm64-v8a/
	cd $(STAGE) && zip -0 -r unaligned.apk lib/
	$(ZIPALIGN) -p -f 4 $(STAGE)/unaligned.apk $@
	$(APKSIGNER) sign --ks $(HOME)/.android/debug.keystore --ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android $@

deploy: $(APK)
	$(ADB) install -r $(APK)
	$(ADB) reverse tcp:8440 tcp:8440

run: deploy
	$(ADB) shell am start -n $(PKG)/android.app.NativeActivity

log:
	$(ADB) logcat -s xrviewer isopod libc:F DEBUG:F

clean:
	rm -rf $(OUT)

# compile_commands.json for clangd (run again when files or flags change)
compdb:
	python3 compile_commands.py $(MAKE)

# The Mac's window: the same but for the headset, on desktop GL
MAC          := $(OUT)/mac
MAC_FLAGS    := -g -O1 -MMD -MP -DGL_SILENCE_DEPRECATION
MAC_CXXFLAGS := $(WARN) -Isrc/mac $(MAC_FLAGS) $(subst -I,-isystem ,$(call ISO_INC,mac))
MAC_OBJS     := $(patsubst src/%.cpp,$(MAC)/%.o,$(wildcard src/*.cpp)) $(MAC)/mac/main.o $(patsubst %.cpp,$(MAC)/iso/%.o,$(call ISO_SRCS,mac))

$(MAC)/%.o: src/%.cpp
	@mkdir -p $(dir $@)
	clang++ $(MAC_CXXFLAGS) -c $< -o $@

$(MAC)/mac/main.o: src/mac/main.mm
	@mkdir -p $(dir $@)
	clang++ -fobjc-arc $(MAC_CXXFLAGS) -c $< -o $@

$(MAC)/iso/%.o: $(ISO)/%.cpp
	@mkdir -p $(dir $@)
	clang++ -std=gnu++20 -w $(MAC_FLAGS) $(call ISO_INC,mac) -c $< -o $@

$(MAC)/xrviewer: $(MAC_OBJS)
	clang++ $(MAC_OBJS) -framework Cocoa -framework OpenGL -o $@

$(MAC)/menu.bin: $(MENU)
	cp $< $@

.PHONY: mac runmac
mac: $(MAC)/xrviewer $(MAC)/menu.bin
runmac: mac
	$(MAC)/xrviewer

# The physics checked on its own, and the engine's GJK + EPA (common/maths/simplex, which its coll_gjk uses) on known overlaps: on the
# Mac, and on the headset's shell (no display). $(1): the objects' folder, $(2): the engine's platform
TEST_ISO     = $(addprefix $(1)/iso/,common/maths/simplex.o common/base/defs.o common/iso/iso.o common/allocators/tlsf.o platforms/$(2)/platform.o platforms/$(2)/_thread.o)

$(MAC)/physicstest: test/physics.cpp $(MAC)/physics.o $(call TEST_ISO,$(MAC),mac)
$(MAC)/epatest: test/epa.cpp $(call TEST_ISO,$(MAC),mac)
$(OBJ)/physicstest: test/physics.cpp $(OBJ)/physics.o $(call TEST_ISO,$(OBJ),android)
$(OBJ)/epatest: test/epa.cpp $(call TEST_ISO,$(OBJ),android)
$(MAC)/physicstest $(MAC)/epatest:
	clang++ $(MAC_CXXFLAGS) $^ -framework OpenGL -o $@
$(OBJ)/physicstest $(OBJ)/epatest:
	$(CXX) $(CXXFLAGS) -fPIE $^ -static-libstdc++ -pie -landroid -llog -lEGL -lGLESv3 -o $@

.PHONY: physicstest epatest physicstest-quest epatest-quest
physicstest epatest: %: $(MAC)/%
	$<
physicstest-quest epatest-quest: %-quest: $(OBJ)/%
	$(ADB) push $< /data/local/tmp/$* >/dev/null
	$(ADB) shell /data/local/tmp/$*

-include $(OBJS:.o=.d) $(MAC_OBJS:.o=.d)
