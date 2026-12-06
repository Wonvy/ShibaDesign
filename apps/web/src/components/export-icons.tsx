import { FileImage, Film, Globe, Image, Layers, PenTool } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ExportTabId } from './ExportDialog';

/**
 * 统一导出界面的格式图标：
 * - PDF（Acrobat）、Photoshop、Illustrator、PowerPoint 的彩色矢量图标取自 asvg.app；
 * - PNG、JPEG、SVG、HTML、视频/GIF、批量导出使用 lucide-react 线框图标。
 */

function PdfBrandIcon(): ReactNode {
  return (
    <svg className="export-tab-icon is-brand" viewBox="0 0 256 256" aria-hidden="true">
      <path
        fill="#B30B00"
        d="M45.5,3.2h165.1c24.7,0,45.5,19.9,45.5,45.5v158.7c0,24.7-19.9,45.5-45.5,45.5H45.5C20.7,252.8,0,232.9,0,207.4V48.6C0,23.1,19.9,3.2,45.5,3.2z"
      />
      <path
        fill="#FFFFFF"
        d="M204.2,147.5c-12-12.8-44.7-7.2-52.6-6.4c-11.2-11.2-19.1-23.9-22.3-28.7c4-12,7.2-25.5,7.2-38.3c0-12-4.8-23.9-17.5-23.9c-4.8,0-8.8,2.4-11.2,6.4c-5.6,9.6-3.2,28.7,5.6,48.6c-4.8,14.4-12.8,35.9-22.3,52.6c-12.8,4.8-40.7,17.5-43.1,31.9c-0.8,4,0.8,8.8,4,11.2c3.2,3.2,7.2,4,11.2,4c16.7,0,33.5-23.1,45.5-43.9c9.6-3.2,24.7-8,39.9-10.4c17.5,16,33.5,18.3,41.5,18.3c11.2,0,15.2-4.8,16.7-8.8C208.9,156.3,207.4,150.7,204.2,147.5z M193,155.5c-0.8,3.2-4.8,6.4-12,4.8c-8.8-2.4-16.7-6.4-23.1-12c5.6-0.8,19.1-2.4,28.7-0.8C189.8,148.3,193.8,150.7,193,155.5z M115.6,59.8c0.8-1.6,2.4-2.4,4-2.4c4,0,4.8,4.8,4.8,8.8c-0.8,9.6-2.4,19.9-5.6,28.7C112.4,77.4,113.2,64.6,115.6,59.8z M114.8,149.9c4-7.2,8.8-20.7,10.4-25.5c4,7.2,11.2,15.2,14.4,19.1C140.4,142.8,126,145.9,114.8,149.9z M87.7,168.3C76.6,185.8,66.2,197,59.8,197c-0.8,0-2.4,0-3.2-0.8c-0.8-1.6-1.6-3.2-0.8-4.8C56.6,185,69.4,176.2,87.7,168.3z"
      />
    </svg>
  );
}

function PhotoshopBrandIcon(): ReactNode {
  return (
    <svg className="export-tab-icon is-brand" viewBox="0 0 240 240" fill="none" aria-hidden="true">
      <path
        d="M196.959 0H43.0414C19.2703 0 0 19.2703 0 43.0414V196.959C0 220.73 19.2703 240 43.0414 240H196.959C220.73 240 240 220.73 240 196.959V43.0414C240 19.2703 220.73 0 196.959 0Z"
        fill="#001E36"
      />
      <path
        d="M83.806 63.7059C115.18 63.7059 132.848 78.4019 132.848 103.005C132.848 131.737 108.905 143.295 86.4483 143.295H71.257V174.339H40.5438V63.7059H83.806ZM71.257 89.9604V117.041H84.7971C94.2092 117.041 100.814 113.243 100.814 103.666C100.814 94.9143 95.1998 89.9604 85.4577 89.9604H71.257Z"
        fill="#31A8FF"
      />
      <path
        d="M139.09 168.89L139.256 143.295C148.007 149.075 160.226 152.708 168.648 152.708C174.427 152.708 177.069 151.056 177.069 148.084C177.069 144.782 173.436 143.46 166.501 141.314C153.126 137.351 138.43 131.902 138.43 114.399C138.43 96.5654 153.126 86.6581 174.427 86.6581C184.5 86.6581 192.756 88.1442 200.021 91.2815L199.856 115.72C194.076 112.252 182.683 109.115 175.252 109.115C169.804 109.115 167.657 110.766 167.657 113.243C167.657 116.215 170.299 117.041 178.225 119.518C193.582 124.141 206.461 129.095 206.461 147.093C206.461 164.266 192.426 175.825 170.464 175.825C158.905 175.825 148.007 173.843 139.09 168.89Z"
        fill="#31A8FF"
      />
    </svg>
  );
}

function IllustratorBrandIcon(): ReactNode {
  return (
    <svg className="export-tab-icon is-brand" viewBox="0 0 240 240" fill="none" aria-hidden="true">
      <path
        d="M196.959 0H43.0414C19.2703 0 0 19.2703 0 43.0414V196.959C0 220.73 19.2703 240 43.0414 240H196.959C220.73 240 240 220.73 240 196.959V43.0414C240 19.2703 220.73 0 196.959 0Z"
        fill="#330000"
      />
      <path
        d="M81.232 63.7059H116.568L156.198 174.339H123.833L118.384 157.496H76.9381L71.4894 174.339H40.4462L81.232 63.7059ZM109.798 131.241L97.7439 94.0885L85.6901 131.241H109.798Z"
        fill="#FF9A00"
      />
      <path
        d="M160.94 70.9713C160.94 63.0454 167.049 57.9267 176.296 57.9267C185.378 57.9267 191.157 63.2107 191.157 70.9713C191.157 78.8973 185.378 84.3465 176.296 84.3465C166.719 84.3465 160.94 79.0625 160.94 70.9713ZM161.765 88.1443H190.662V174.339H161.765V88.1443Z"
        fill="#FF9A00"
      />
    </svg>
  );
}

function PowerPointBrandIcon(): ReactNode {
  return (
    <svg className="export-tab-icon is-brand" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <ellipse cx="23.9984" cy="24" rx="18.7483" ry="18.75" fill="url(#shiba-ppt-0)" />
      <ellipse cx="23.9984" cy="24" rx="18.7483" ry="18.75" fill="url(#shiba-ppt-1)" />
      <ellipse cx="23.9984" cy="24" rx="18.7483" ry="18.75" fill="url(#shiba-ppt-2)" fillOpacity="0.5" />
      <path
        d="M24.001 5.25C34.3552 5.25023 42.749 13.6448 42.749 24C42.749 27.4447 41.8181 30.6714 40.1973 33.4453L40.502 32.7705C42.3575 28.6507 39.3417 23.9889 34.8232 23.9922L27.3613 23.998C25.5062 23.9994 24.0011 22.4957 24.001 20.6406V13.165C24.0009 8.64486 19.3337 5.63223 15.2148 7.49414L14.6152 7.76562C17.3755 6.16617 20.5813 5.25 24.001 5.25Z"
        fill="url(#shiba-ppt-3)"
      />
      <path
        d="M24.001 5.25C34.3552 5.25023 42.749 13.6448 42.749 24C42.749 27.4447 41.8181 30.6714 40.1973 33.4453L40.502 32.7705C42.3575 28.6507 39.3417 23.9889 34.8232 23.9922L27.3613 23.998C25.5062 23.9994 24.0011 22.4957 24.001 20.6406V13.165C24.0009 8.64486 19.3337 5.63223 15.2148 7.49414L14.6152 7.76562C17.3755 6.16617 20.5813 5.25 24.001 5.25Z"
        fill="url(#shiba-ppt-4)"
      />
      <path
        d="M24.001 5.25C34.3552 5.25023 42.749 13.6448 42.749 24C42.749 27.4447 41.8181 30.6714 40.1973 33.4453L40.502 32.7705C42.3575 28.6507 39.3417 23.9889 34.8232 23.9922L27.3613 23.998C25.5062 23.9994 24.0011 22.4957 24.001 20.6406V13.165C24.0009 8.64486 19.3337 5.63223 15.2148 7.49414L14.6152 7.76562C17.3755 6.16617 20.5813 5.25 24.001 5.25Z"
        fill="url(#shiba-ppt-5)"
        fillOpacity="0.8"
      />
      <path
        d="M24.001 5.25C34.3552 5.25023 42.749 13.6448 42.749 24C42.749 27.4447 41.8181 30.6714 40.1973 33.4453L40.502 32.7705C42.3575 28.6507 39.3417 23.9889 34.8232 23.9922L27.3613 23.998C25.5062 23.9994 24.0011 22.4957 24.001 20.6406V13.165C24.0009 8.64486 19.3337 5.63223 15.2148 7.49414L14.6152 7.76562C17.3755 6.16617 20.5813 5.25 24.001 5.25Z"
        fill="url(#shiba-ppt-6)"
      />
      <path
        d="M24.001 5.25C34.3552 5.25023 42.749 13.6448 42.749 24C42.749 27.4447 41.8181 30.6714 40.1973 33.4453L40.502 32.7705C42.3575 28.6507 39.3417 23.9889 34.8232 23.9922L27.3613 23.998C25.5062 23.9994 24.0011 22.4957 24.001 20.6406V13.165C24.0009 8.64486 19.3337 5.63223 15.2148 7.49414L14.6152 7.76562C17.3755 6.16617 20.5813 5.25 24.001 5.25Z"
        fill="url(#shiba-ppt-7)"
      />
      <rect x="4" y="23" width="16" height="16" rx="3.25" fill="url(#shiba-ppt-8)" />
      <rect x="4" y="23" width="16" height="16" rx="3.25" fill="url(#shiba-ppt-9)" fillOpacity="0.3" />
      <path
        d="M11.2195 32.5938V35.5713H9.16113V26.4285H12.3411C13.4797 26.4285 14.3464 26.6771 14.9412 27.1744C15.5403 27.6717 15.8398 28.4092 15.8398 29.3868C15.8398 30.3942 15.5042 31.1805 14.8329 31.7459C14.1659 32.3112 13.2694 32.5938 12.1436 32.5938H11.2195ZM11.2195 28.0097V31.0126H12.0799C12.5897 31.0126 12.9827 30.8788 13.2588 30.611C13.535 30.3432 13.6731 29.9585 13.6731 29.457C13.6731 28.9937 13.5371 28.6366 13.2652 28.3858C12.9975 28.135 12.613 28.0097 12.1117 28.0097H11.2195Z"
        fill="white"
      />
      <defs>
        <linearGradient
          id="shiba-ppt-0"
          x1="22.096"
          y1="4.05626"
          x2="-0.876391"
          y2="26.0329"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0.0582736" stopColor="#FF7F48" />
          <stop offset="1" stopColor="#E5495B" />
        </linearGradient>
        <radialGradient
          id="shiba-ppt-1"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(31.4094 16.1307) rotate(135) scale(37.6453 63.3621)"
        >
          <stop offset="0.151523" stopColor="#AA1D2D" />
          <stop offset="0.380855" stopColor="#D12B18" stopOpacity="0.44" />
          <stop offset="0.601996" stopColor="#FF3C00" stopOpacity="0" />
        </radialGradient>
        <radialGradient
          id="shiba-ppt-2"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(-1.29405 39.2412) rotate(-25.2832) scale(35.6859 64.6502)"
        >
          <stop offset="0.4067" stopColor="#FF66FB" />
          <stop offset="1" stopColor="#EA3D01" stopOpacity="0" />
        </radialGradient>
        <linearGradient
          id="shiba-ppt-3"
          x1="27.5493"
          y1="28.1723"
          x2="47.729"
          y2="13.2157"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0.310768" stopColor="#FF6E30" />
          <stop offset="0.634576" stopColor="#FFA05C" />
        </linearGradient>
        <radialGradient
          id="shiba-ppt-4"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(20.8504 26.2421) rotate(11.8349) scale(24.2391 23.1082)"
        >
          <stop offset="0.78593" stopColor="#FFA05C" stopOpacity="0" />
          <stop offset="0.904889" stopColor="#FFCE84" />
        </radialGradient>
        <radialGradient
          id="shiba-ppt-5"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(24.653 23.7187) rotate(-33.1977) scale(24.4755 23.4062)"
        >
          <stop offset="0.295239" stopColor="#FF99E9" />
          <stop offset="0.727968" stopColor="#FF99E9" stopOpacity="0" />
        </radialGradient>
        <radialGradient
          id="shiba-ppt-6"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(21.9045 26.5812) rotate(-48.864) scale(26.059 23.7991)"
        >
          <stop stopColor="#FD6EF9" />
          <stop offset="0.637205" stopColor="#FF9944" />
          <stop offset="0.85186" stopColor="#FCC479" />
        </radialGradient>
        <radialGradient
          id="shiba-ppt-7"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(20.199 7.72799) rotate(98.3949) scale(13.2634 29.9755)"
        >
          <stop offset="0.144283" stopColor="#FF8D13" />
          <stop offset="0.537266" stopColor="#FF7F29" stopOpacity="0" />
        </radialGradient>
        <radialGradient
          id="shiba-ppt-8"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(3.99805 23) rotate(45) scale(22.6274)"
        >
          <stop stopColor="#F8193E" />
          <stop offset="0.939062" stopColor="#920616" />
        </radialGradient>
        <radialGradient
          id="shiba-ppt-9"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(11.998 32.6) rotate(90) scale(11.2 12.75)"
        >
          <stop offset="0.575893" stopColor="#FFB055" stopOpacity="0" />
          <stop offset="0.973806" stopColor="#FFF2BE" />
        </radialGradient>
      </defs>
    </svg>
  );
}

export function ExportTabIcon(props: { tab: ExportTabId }): ReactNode {
  switch (props.tab) {
    case 'pdf':
      return <PdfBrandIcon />;
    case 'psd':
      return <PhotoshopBrandIcon />;
    case 'ai':
      return <IllustratorBrandIcon />;
    case 'pptx':
      return <PowerPointBrandIcon />;
    case 'png':
      return <Image size={15} className="export-tab-icon" aria-hidden="true" />;
    case 'jpeg':
      return <FileImage size={15} className="export-tab-icon" aria-hidden="true" />;
    case 'svg':
      return <PenTool size={15} className="export-tab-icon" aria-hidden="true" />;
    case 'html':
      return <Globe size={15} className="export-tab-icon" aria-hidden="true" />;
    case 'video':
      return <Film size={15} className="export-tab-icon" aria-hidden="true" />;
    case 'batch':
      return <Layers size={15} className="export-tab-icon" aria-hidden="true" />;
  }
}
