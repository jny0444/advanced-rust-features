(function () {
    "use strict";

    function initializeScrollspy() {
        const sidebar = document.querySelector("#sidebar .sidebar-scrollbox");
        const activeChapterLink = document.querySelector(
            "#sidebar .chapter-item > a.active"
        );
        const main = document.querySelector("main");

        if (!sidebar || !activeChapterLink || !main) {
            return;
        }

        const headings = Array.from(main.querySelectorAll("h2[id]"));
        if (headings.length === 0) {
            return;
        }

        const chapterItem = activeChapterLink.closest(".chapter-item");
        if (!chapterItem || chapterItem.querySelector(".in-page-toc")) {
            return;
        }

        chapterItem.classList.add("expanded", "has-in-page-toc");

        const toc = document.createElement("ol");
        toc.className = "in-page-toc";
        toc.setAttribute("aria-label", "On this page");

        const links = headings.map((heading) => {
            const item = document.createElement("li");
            const link = document.createElement("a");

            link.href = `#${encodeURIComponent(heading.id)}`;
            link.textContent = heading.textContent.trim();
            item.appendChild(link);
            toc.appendChild(item);

            return link;
        });

        chapterItem.appendChild(toc);

        let activeIndex = -1;
        let ticking = false;

        function revealLink(link) {
            const sidebarRect = sidebar.getBoundingClientRect();
            const linkRect = link.getBoundingClientRect();

            if (
                linkRect.top < sidebarRect.top ||
                linkRect.bottom > sidebarRect.bottom
            ) {
                sidebar.scrollTo({
                    top:
                        sidebar.scrollTop +
                        linkRect.top -
                        sidebarRect.top -
                        sidebar.clientHeight / 3,
                    behavior: "smooth",
                });
            }
        }

        function setActiveHeading(index) {
            if (index === activeIndex) {
                return;
            }

            if (activeIndex >= 0) {
                links[activeIndex].classList.remove("active-heading");
                links[activeIndex].removeAttribute("aria-current");
            }

            activeIndex = index;
            const link = links[activeIndex];
            link.classList.add("active-heading");
            link.setAttribute("aria-current", "location");
            revealLink(link);
        }

        function updateActiveHeading() {
            const readingLine = Math.min(160, window.innerHeight * 0.25);
            let index = 0;

            for (let i = 0; i < headings.length; i += 1) {
                if (headings[i].getBoundingClientRect().top <= readingLine) {
                    index = i;
                } else {
                    break;
                }
            }

            if (
                window.innerHeight + window.scrollY >=
                document.documentElement.scrollHeight - 2
            ) {
                index = headings.length - 1;
            }

            setActiveHeading(index);
            ticking = false;
        }

        function requestUpdate() {
            if (!ticking) {
                ticking = true;
                window.requestAnimationFrame(updateActiveHeading);
            }
        }

        window.addEventListener("scroll", requestUpdate, { passive: true });
        window.addEventListener("resize", requestUpdate);
        requestUpdate();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initializeScrollspy);
    } else {
        initializeScrollspy();
    }
})();
