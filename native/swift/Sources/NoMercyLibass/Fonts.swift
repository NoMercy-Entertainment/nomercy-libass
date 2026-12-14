import Foundation
import Libass

public enum LibassFonts {
    public static var fallback: URL? {
        Bundle.module.url(forResource: "default", withExtension: "ttf")
    }
}
