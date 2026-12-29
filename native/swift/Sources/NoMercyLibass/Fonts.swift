import Foundation
import Libass

public enum LibassFonts {
    public static var fallback: URL? {
        Bundle.module.url(forResource: "default", withExtension: "ttf")
    }

    /// The folder of script fonts, for letters the default face lacks.
    public static var scripts: URL? {
        Bundle.module.url(forResource: "fallback", withExtension: nil)
    }
}
