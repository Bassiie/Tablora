# Finds Java for the other scripts and puts it in JAVA_HOME. Not meant to be run by itself.
# Your own JAVA_HOME comes first, then the Java that Android Studio brings along. Without either, Java has to be in the PATH.
if [ -z "${JAVA_HOME:-}" ]; then
    for jbr in \
        "/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
        "$HOME/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
        /opt/android-studio/jbr \
        /usr/local/android-studio/jbr \
        "$HOME/android-studio/jbr" \
        /snap/android-studio/current/jbr; do
        if [ -x "$jbr/bin/java" ]; then export JAVA_HOME="$jbr"; break; fi
    done
fi
